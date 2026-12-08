/*
  豆の販売情報DB：観測ログの読み書き

    runs/YYYY-MM-DD.json       実行の記録（1日に何回走っても追記する）
    shops/YYYY-MM-DD.jsonl.gz  店ごとの取得結果（成功・失敗の種類・対象外の理由、件数）と、その日の規約の状態
    items/YYYY-MM-DD.jsonl.gz  豆ごとの観測（事実の項目と、バリエーションごとの容量・価格・在庫）

  ・過去の日のファイルは書きかえない。記録するのは、実行した日（日本時間）の分だけ（例外は db:forget だけ）
  ・同じ日の再実行や1店だけの実行では、その日のファイルのうち、その回に扱った店の分だけを置きかえる。
    ただし、先に成功した記録を、あとの失敗で消さない（失敗したことは runs に残る）
*/
import { gzipSync, gunzipSync } from 'node:zlib';
import { readFile, writeFile, mkdir, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { readJSON, writeJSON, today, daysBetween } from '../lib.mjs';
import { SCHEMA } from './observe.mjs';

export const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
export const KINDS = ['runs', 'shops', 'items'];
export const fileOf = (dir, kind, day) => path.join(dir, kind, kind === 'runs' ? `${day}.json` : `${day}.jsonl.gz`);

const byShop = (a, b) => (a.shop < b.shop ? -1 : a.shop > b.shop ? 1 : 0);
const byShopKey = (a, b) => byShop(a, b) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

export async function readJSONL(file) {
  let buf;
  try {
    buf = await readFile(file);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  return gunzipSync(buf).toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

// 中身が同じなら書きなおさない（git の差分を増やさない）
export async function writeJSONL(file, rows) {
  const text = rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');
  try {
    if (gunzipSync(await readFile(file)).toString('utf8') === text) return false;
  } catch { /* 無いか読めなければ書く */ }
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await writeFile(tmp, gzipSync(Buffer.from(text, 'utf8'), { level: 9 }));
  await rename(tmp, file);
  return true;
}

export async function listDays(dir, kind = 'items') {
  try {
    return (await readdir(path.join(dir, kind))).map((f) => f.slice(0, 10)).filter((d) => DAY_RE.test(d)).sort();
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}

// 記録のある日（shops か items のどちらかがある日）
export async function allDays(dir) {
  return [...new Set([...(await listDays(dir, 'shops')), ...(await listDays(dir, 'items'))])].sort();
}

export async function readDay(dir, day) {
  return {
    shops: (await readJSONL(fileOf(dir, 'shops', day))) || [],
    items: (await readJSONL(fileOf(dir, 'items', day))) || [],
    runs: await readJSON(fileOf(dir, 'runs', day), []),
  };
}

/**
 * 観測（collect.mjs が DB_OBSERVE に書き出したもの）を、その日の観測ログに記録する。
 * @returns {{ day, replaced: string[], kept: string[], shops: number, items: number }}
 */
export async function record(dir, obs, { now = today() } = {}) {
  if (!obs || obs.schema !== SCHEMA || !obs.run || !Array.isArray(obs.shops) || !Array.isArray(obs.items)) {
    throw new Error('観測ファイルの形が想定と違います（collect.mjs の DB_OBSERVE で書き出したファイルを指定してください）');
  }
  const day = obs.run.day;
  if (!DAY_RE.test(day || '')) throw new Error('観測ファイルに日付がありません');
  if (Math.abs(daysBetween(day, now)) > 1) {
    throw new Error(`観測の日付（${day}）が今日（${now}）から離れています。過去の日の観測ログは書きかえません`);
  }
  const old = await readDay(dir, day);
  const prior = new Map(old.shops.map((s) => [s.shop, s]));
  const replace = new Set();
  const kept = [];
  for (const s of obs.shops) {
    const p = prior.get(s.shop);
    if (s.status === 'error' && p && p.status === 'ok') { kept.push(s.shop); continue; }
    replace.add(s.shop);
  }
  const shops = [...old.shops.filter((s) => !replace.has(s.shop)), ...obs.shops.filter((s) => replace.has(s.shop))].sort(byShop);
  const items = [...old.items.filter((r) => !replace.has(r.shop)), ...obs.items.filter((r) => replace.has(r.shop))].sort(byShopKey);
  await writeJSONL(fileOf(dir, 'shops', day), shops);
  await writeJSONL(fileOf(dir, 'items', day), items);
  const entry = {
    ...obs.run,
    shops: obs.shops.map((s) => ({ shop: s.shop, status: s.status, ...(s.error ? { error: s.error.kind } : {}), recorded: s.recorded })),
    kept,
  };
  const runs = old.runs;
  const i = entry.runId ? runs.findIndex((r) => r.runId === entry.runId && r.attempt === entry.attempt) : -1;
  if (i >= 0) runs[i] = entry; else runs.push(entry);
  await writeJSON(fileOf(dir, 'runs', day), runs);
  return {
    day, replaced: [...replace], kept,
    shops: shops.filter((s) => s.status === 'ok').length,
    items: items.length,
  };
}

/* ---------- 掲載停止や削除の依頼に応じて、1店の分を観測ログから消す ----------
   過去の日のファイルを書きかえる唯一の例外。count だけなら何も変えない */
export async function forgetShop(dir, shopId, { apply = false } = {}) {
  const counts = { days: 0, shopRows: 0, itemRows: 0, runEntries: 0 };
  for (const day of await allDays(dir)) {
    const d = await readDay(dir, day);
    const shops = d.shops.filter((s) => s.shop !== shopId);
    const items = d.items.filter((r) => r.shop !== shopId);
    const hit = (d.shops.length - shops.length) + (d.items.length - items.length);
    let runsHit = 0;
    const runs = d.runs.map((r) => {
      const left = (r.shops || []).filter((s) => s.shop !== shopId);
      const kept = (r.kept || []).filter((s) => s !== shopId);
      if (left.length !== (r.shops || []).length || kept.length !== (r.kept || []).length || r.only === shopId) runsHit++;
      return { ...r, shops: left, kept, ...(r.only === shopId ? { only: '（削除したお店）' } : {}) };
    });
    if (!hit && !runsHit) continue;
    counts.days++;
    counts.shopRows += d.shops.length - shops.length;
    counts.itemRows += d.items.length - items.length;
    counts.runEntries += runsHit;
    if (!apply) continue;
    await writeJSONL(fileOf(dir, 'shops', day), shops);
    await writeJSONL(fileOf(dir, 'items', day), items);
    if (runsHit) await writeJSON(fileOf(dir, 'runs', day), runs);
  }
  return counts;
}

export async function removeFile(file) {
  await rm(file, { force: true });
}
