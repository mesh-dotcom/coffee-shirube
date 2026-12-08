/*
  豆の販売情報DB：git の履歴にある過去の data/beans.json を、観測ログにする（npm run db:backfill。手元で1回だけ）

  ・その日のうち最後のコミットの data/beans.json から、その日に確かめた豆（checkedAt がその日）だけを使う
  ・規約は、同じコミットの data/shops.json（その時点の状態）で判定する（商業利用の禁止・未確認・止めた店は入れない）
  ・data/beans.json にはサイトに載せた豆と、最小容量の代表価格しかないので、行に「バックフィル」の印を付ける
    （在庫切れ・ブレンド・ほかの容量は分からない。表を作るとき、この日は「一覧から消えた」の判定に使わない）
  ・すでに記録がある日と、今日の分は書かない（過去の日の観測ログは書きかえない）
  ・当時の読み取りの誤り・価格の誤りは、いまの知識で外す
      - いまのキャッシュ（data/cache.json）やルールで「豆ではない」とする商品（グッズ・セットなど）は入れない。ブレンドと分かった商品は、ブレンドとして入れる
      - 円ではなくドルで受け取っていた日（その店のその日の価格の中央値が 300 円未満）は、その店の価格を空にする
      - 点検と同じく、300 円未満・60,000 円を超える価格は空にする
*/
import { execFileSync } from 'node:child_process';
import { today, writeJSON, looksLikeGoods } from '../lib.mjs';
import { extractByRules } from '../rules.mjs';
import { SCHEMA, dbGate, termsSnapshot, readCount } from './observe.mjs';
import { allDays, fileOf, writeJSONL } from './store.mjs';

const PRICE_MIN = 300; // scripts/health.mjs と同じ
const PRICE_MAX = 60000;

// いまの知識で、豆か・シングルオリジンかを判断する（キャッシュにあればその読み取り、無ければ商品名だけでルールに当てる）
function judge(cache, b) {
  const c = cache[b.id]?.data;
  if (c?.blocked) return null; // 商品ページが noindex
  if (c) return c.is_coffee_beans ? { single: c.single_origin !== false } : null;
  if (looksLikeGoods(b.name || '')) return null;
  const x = extractByRules({ name: b.name || '', productType: 'coffee beans', tags: '', text: '', variants: [{ title: '100g', price: 0, available: true }] });
  return x.is_coffee_beans ? { single: x.single_origin !== false } : null;
}

const jstDate = (iso) => new Date(Date.parse(iso) + 9 * 3600e3).toISOString().slice(0, 10);
const ATTRS = ['name', 'country', 'region', 'maker', 'makerKind', 'producer', 'station', 'varieties', 'processGroups', 'processNote', 'altitude', 'roast', 'notes'];

// サイトの errors の文から、失敗の種類を推しはかる
function kindOf(message) {
  const m = String(message || '');
  if (/429|混んで/.test(m)) return 'busy';
  if (/HTTP 5\d\d/.test(m)) return 'server';
  if (/robots\.txt/.test(m)) return 'robots';
  if (/noindex/.test(m)) return 'noindex';
  if (/円ではなく|USD|currency/i.test(m)) return 'currency';
  if (/timeout|時間切れ/i.test(m)) return 'timeout';
  return 'other';
}

export async function backfill(dir, { repo, since = '2026-11-21', now = today() } = {}) {
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  const lines = git('log', '--reverse', `--since=${since}T00:00:00+09:00`, '--format=%H', '--', 'data/beans.json').trim().split('\n').filter(Boolean);
  const byDay = new Map();
  for (const h of lines) {
    let beans;
    try { beans = JSON.parse(git('show', `${h}:data/beans.json`)); } catch { continue; }
    if (!beans?.generatedAt || !Array.isArray(beans.beans)) continue;
    let conf;
    try { conf = JSON.parse(git('show', `${h}:data/shops.json`)); } catch { conf = { shops: [] }; }
    byDay.set(jstDate(beans.generatedAt), { h, beans, conf }); // 同じ日なら、あとのコミットで上書き（その日の最後の状態）
  }
  let cache = {};
  try { cache = JSON.parse(git('show', 'HEAD:data/cache.json')); } catch { /* 無ければ商品名だけで判断 */ }
  const existing = new Set(await allDays(dir));
  const written = [];
  const skipped = [];
  const dropped = { notBeans: 0, prices: 0 };
  for (const [day, { h, beans, conf }] of [...byDay].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (existing.has(day) || day >= now) { skipped.push(day); continue; }
    const errors = new Map((beans.errors || []).map((e) => [e.shop, e.message]));
    const seen = [];
    for (const b of beans.beans.filter((x) => x.checkedAt === day)) {
      const j = judge(cache, b);
      if (!j) { dropped.notBeans++; continue; }
      seen.push({ ...b, _single: j.single });
    }
    // 円以外で受け取っていた店（その日の価格の中央値が 300 円未満）
    const foreign = new Set();
    for (const shopId of new Set(seen.map((b) => b.shop))) {
      const ps = seen.filter((b) => b.shop === shopId && b.price != null).map((b) => b.price).sort((a, c) => a - c);
      if (ps.length && ps[Math.floor(ps.length / 2)] < PRICE_MIN) foreign.add(shopId);
    }
    const shops = [];
    const items = [];
    for (const s of conf.shops || []) {
      const base = {
        v: SCHEMA, date: day, shop: s.id, name: s.name || s.id, url: s.url || null, area: s.area || null, platform: null,
        status: null, error: null, reason: null, listed: null, recorded: 0, inStock: 0, published: 0, terms: termsSnapshot(s), backfill: true,
      };
      const g = dbGate(s);
      if (!g.ok) { shops.push({ ...base, status: 'excluded', reason: g.reason }); continue; }
      const mine = seen.filter((b) => b.shop === s.id);
      if (errors.has(s.id) && !mine.length) {
        shops.push({ ...base, status: 'error', error: { kind: kindOf(errors.get(s.id)), message: String(errors.get(s.id)).slice(0, 200) } });
        continue;
      }
      if (!mine.length) { shops.push({ ...base, status: 'unknown', reason: 'この日のサイトのデータに、この店の豆が無い' }); continue; }
      shops.push({ ...base, status: 'ok', recorded: mine.length, inStock: mine.length, published: mine.length });
      for (const b of mine) {
        const attrs = Object.fromEntries(ATTRS.filter((k) => b[k] != null && !(Array.isArray(b[k]) && !b[k].length)).map((k) => [k, b[k]]));
        let price = b.price ?? null;
        let priceNote = null;
        if (price != null && foreign.has(s.id)) { price = null; priceNote = 'currency'; } // 円以外で受け取っていた
        else if (price != null && (price < PRICE_MIN || price > PRICE_MAX)) { price = null; priceNote = 'out_of_range'; }
        if (priceNote) dropped.prices++;
        items.push({
          v: SCHEMA, date: day, shop: s.id, key: b.id, url: b.url, productId: null, publishedAt: null,
          ...attrs, single: b._single, decaf: false,
          how: 'backfill', extractor: null, read: readCount(attrs), pageChecked: true, published: true, inStock: true,
          variants: [{ id: null, title: null, grams: b.grams ?? null, price, compareAt: null, available: true, grind: null, from: !!b.from }],
          backfill: { scope: 'site', price: 'min-size', ...(priceNote ? { priceDropped: priceNote } : {}) }, // サイトに載せた豆だけ・最小容量の価格だけ
        });
      }
    }
    shops.sort((a, b) => (a.shop < b.shop ? -1 : 1));
    items.sort((a, b) => (a.shop < b.shop ? -1 : a.shop > b.shop ? 1 : a.key < b.key ? -1 : 1));
    await writeJSONL(fileOf(dir, 'shops', day), shops);
    await writeJSONL(fileOf(dir, 'items', day), items);
    await writeJSON(fileOf(dir, 'runs', day), [{
      v: SCHEMA, day, at: beans.generatedAt, seconds: null, commit: h, runId: null, attempt: null, event: 'backfill',
      rules: null, extractor: null, only: null, backfill: true,
      shops: shops.map((s) => ({ shop: s.shop, status: s.status, ...(s.error ? { error: s.error.kind } : {}), recorded: s.recorded })), kept: [],
    }]);
    written.push(day);
  }
  return { written, skipped, dropped };
}
