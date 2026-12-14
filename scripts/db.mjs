#!/usr/bin/env node
/*
  豆の販売情報DB のコマンド（説明は docs/database.md）

    npm run db:record   -- --from 観測ファイル        毎日の収集の観測を、その日の観測ログに記録する（Actions から使う）
    npm run db:build                                  観測ログから表を作りなおす
    npm run db:backfill [-- --since 2026-11-21]       git の履歴にある過去の data/beans.json を観測ログにする（手元で1回だけ）
    npm run db:report   -- --shop 店ID [--out フォルダ]  店別の比較レポート（Markdown と CSV）
    npm run db:compare  -- --file 価格表.csv [--out フォルダ]  手持ちの価格表を市場と比べる
    npm run db:forget   -- --shop 店ID [--yes]        掲載停止や削除の依頼があった店のデータを、観測ログから消す

  DB の場所は --db か、環境変数 DB_DIR で指定する（非公開リポジトリを手元に取りこんだフォルダ。Actions では .db-store）。
  公開リポジトリにコミットされる場所は指定できない。
  db:report・db:compare の結果は、どのリポジトリにも入らない作業フォルダ（既定: ホームの coffee-shirube-work）に書く。
  画面には件数とファイルの場所だけを出し、価格などの中身は出さない（Actions のログは誰でも見られるため）。
*/
import path from 'node:path';
import os from 'node:os';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { stepSummary } from './lib.mjs';
import { record, forgetShop } from './db/store.mjs';
import { build } from './db/build.mjs';
import { backfill } from './db/backfill.mjs';
import { report, compare } from './db/analyze.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const cmd = args[0];
const has = (n) => args.includes(n);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const log = (...a) => console.log(...a);

const inside = (p, base) => { const rel = path.relative(base, p); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)); };
// git の作業フォルダの中で、.gitignore で除外されている場所か（git が無ければ false）
function ignoredInRepo(top, abs) {
  const rel = path.relative(top, abs).split(path.sep).join('/');
  try {
    execFileSync('git', ['-C', top, 'check-ignore', '-q', `${rel}/.probe`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}
function repoTop(abs) {
  let p = abs;
  while (!existsSync(p) && path.dirname(p) !== p) p = path.dirname(p);
  try {
    return execFileSync('git', ['-C', p, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null; // git のリポジトリの外（か、git が無い）
  }
}

// DB の場所。公開リポジトリにコミットされる場所は使わない
function dbDir() {
  const d = opt('--db') || process.env.DB_DIR;
  if (!d) throw new Error('DB の場所を指定してください。例（PowerShell）: $env:DB_DIR = "C:\\Users\\あなた\\coffee-shirube-db" か、--db フォルダ');
  const abs = path.resolve(d);
  if (inside(abs, path.join(ROOT, 'data'))) throw new Error('DB を data/ の中には置けません（公開リポジトリにコミットされるため）');
  if (inside(abs, ROOT) && !ignoredInRepo(ROOT, abs)) {
    throw new Error(`DB の場所（${abs}）が公開リポジトリの中で、.gitignore に入っていません。公開リポジトリの外か、.db-store/ を使ってください`);
  }
  return abs;
}

// 結果や入力の場所。どのリポジトリにもコミットされない場所だけ
function privatePlace(abs, what) {
  const top = repoTop(abs);
  if (top && !ignoredInRepo(path.resolve(top), abs)) {
    throw new Error(`${what}（${abs}）が git のリポジトリ（${top}）の中です。どのリポジトリにも入らない場所にしてください`);
  }
  return abs;
}
const workDir = () => privatePlace(path.resolve(opt('--out') || process.env.SHIRUBE_WORK_DIR || path.join(os.homedir(), 'coffee-shirube-work')), '結果の置き場所');

async function main() {
  if (cmd === 'record') {
    const from = opt('--from');
    if (!from) throw new Error('--from に観測ファイル（collect.mjs の DB_OBSERVE）を指定してください');
    const obs = JSON.parse(await readFile(from, 'utf8'));
    const r = await record(dbDir(), obs);
    log(`観測ログに記録しました（${r.day}）: 置きかえた店 ${r.replaced.length}・先の成功を残した店 ${r.kept.length} ／ この日の記録 ${r.shops}店・豆 ${r.items}件`);
    await stepSummary([`## 豆の販売情報DB（${r.day}）`, '', `この日の記録: ${r.shops}店・豆 ${r.items}件（この回に置きかえた店 ${r.replaced.length}・先の成功を残した店 ${r.kept.length}）`, ''].join('\n'));
  } else if (cmd === 'build') {
    const r = await build(dbDir());
    log(`表を作りなおしました: ${r.counts.days}日分・${r.counts.shops}店・豆 ${r.counts.beans}件・バリエーション ${r.counts.variants}件`);
  } else if (cmd === 'backfill') {
    const dir = dbDir();
    const r = await backfill(dir, { repo: opt('--repo') || ROOT, since: opt('--since') || '2026-11-21' });
    log(`過去のデータを観測ログにしました: ${r.written.length}日分${r.written.length ? `（${r.written[0]} 〜 ${r.written.at(-1)}）` : ''}。すでに記録がある日・今日 ${r.skipped.length}日分は飛ばしました`);
    log(`  いまの読み取りで豆ではないと分かった ${r.dropped.notBeans}件は入れず、円以外や範囲外だった価格 ${r.dropped.prices}件は空にしました`);
    const b = await build(dir);
    log(`表を作りなおしました: ${b.counts.days}日分・${b.counts.shops}店・豆 ${b.counts.beans}件`);
    log('DB のフォルダで git add -A → git commit → git push をすると、非公開リポジトリに保存されます');
  } else if (cmd === 'report') {
    const shop = opt('--shop');
    if (!shop) throw new Error('--shop に店ID を指定してください');
    const out = workDir();
    const r = await report(dbDir(), shop, out);
    log(`レポートを書きました（${r.files.length}ファイル）: ${out}`);
  } else if (cmd === 'compare') {
    const file = opt('--file');
    if (!file) throw new Error('--file に価格表の CSV（商品名・国・精製・焙煎度・容量g・税込価格）を指定してください');
    privatePlace(path.resolve(file), '価格表の CSV');
    const out = workDir();
    const r = await compare(dbDir(), path.resolve(file), out);
    log(`比べました: ${r.rows}件のうち、相場と比べられたのは ${r.matched}件 → ${r.file}`);
  } else if (cmd === 'forget') {
    const shop = opt('--shop');
    if (!shop) throw new Error('--shop に店ID を指定してください');
    const dir = dbDir();
    const c = await forgetShop(dir, shop, { apply: false });
    log(`「${shop}」の記録: ${c.days}日分（店の行 ${c.shopRows}・豆の行 ${c.itemRows}・実行の記録 ${c.runEntries}）`);
    if (!c.days) { log('消すものはありませんでした'); return; }
    if (!has('--yes')) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const ans = await rl.question('観測ログから消して、表も作りなおします。元には戻せません。よければ yes と入力してください: ');
      rl.close();
      if (ans.trim() !== 'yes') { log('やめました'); return; }
    }
    await forgetShop(dir, shop, { apply: true });
    await build(dir);
    log('消しました。DB のフォルダで git add -A → git commit → git push をしてください。git の履歴からも消すときは docs/database.md の「データの消し方」を見てください');
  } else {
    log('使い方: node scripts/db.mjs record|build|backfill|report|compare|forget（docs/database.md）');
    process.exitCode = 1;
  }
}

await main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
