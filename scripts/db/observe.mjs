/*
  豆の販売情報DB：収集の1回分の「観測」を作る（scripts/collect.mjs から使う）

  ・サイト用の収集で取得した一覧（Shopify の products.json など）と、読み取り済みのキャッシュだけを使う。
    DB のためにお店へアクセスすることはしない。サイトが読まなかった商品（在庫切れなど）は、
    手元にある一覧の情報だけで、通信なしのルール読み取りをする（MAX_NEW_EXTRACTIONS も Claude API も使わない）
  ・サイトに出す条件（在庫あり・シングルオリジン）より広く、在庫切れ・ブレンド・容量違いのバリエーションも残す。
    器具・ドリップバッグ・セット・定期便・生豆（読み取りで「豆ではない」としたもの）と、noindex の商品は残さない
  ・説明文・タグ・写真は残さない。残すのは事実の項目と、容量・価格・在庫だけ
  ・規約で情報の商業利用を禁止しているお店、規約が未確認・保留のお店、止めたお店は、豆を残さず「対象外」と理由だけ残す
*/
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gramsOf, isGround } from '../lib.mjs';
import * as rules from '../rules.mjs';

export const SCHEMA = 1; // 観測ログの行の形の版。項目を足したら上げる（古い行もそのまま読めるようにする）

/* ---------- DB に入れてよいお店か ----------
   サイトに載せる条件（scripts/lib.mjs の termsGate）より厳しく、情報の商業利用が「禁止されていない」と確かめた店か、
   掲載の許諾をもらった店だけ。毎回その日の shops.json で判定するので、許諾を記録した日から記録が始まる */
export function dbGate(shop) {
  if (!shop || shop.enabled === false) return { ok: false, reason: '掲載を止めたお店' };
  const t = shop.terms || {};
  if (t.status === 'permission') return { ok: true };
  if (t.status === 'ng') return { ok: false, reason: '利用規約で自動収集が禁止されている' };
  if (t.status !== 'ok') return { ok: false, reason: '利用規約の確認がまだか、保留' };
  if (t.commercial === 'ng') return { ok: false, reason: '利用規約で情報の商業利用が禁止されている' };
  if (t.commercial !== 'ok') return { ok: false, reason: '情報の商業利用ができるか未確認' };
  return { ok: true };
}

// その日の規約の状態（観測ごとに残す）
export function termsSnapshot(shop) {
  const t = shop?.terms || {};
  return {
    status: t.status || null,
    commercial: t.commercial || null,
    permission: t.status === 'permission',
    eyeChecked: t.checkedBy === '目視確認',
    checkedAt: t.checkedAt || null,
    changed: t.changed || null,
  };
}

// 取得の失敗を種類に分ける（点検や Issue には、この種類と件数だけを出す）
export function errorKind(e) {
  if (!e) return 'other';
  if (e.status === 429) return 'busy';
  if (e.status >= 500) return 'server';
  if (e.name === 'TimeoutError' || e.name === 'AbortError') return 'timeout';
  if (e instanceof TypeError && /fetch failed/i.test(e.message)) return 'network';
  if (e.robots || /robots\.txt/.test(e.message || '')) return 'robots';
  if (e.noindex || /noindex/.test(e.message || '')) return 'noindex';
  if (e.login) return 'login';
  if (e.currency) return 'currency';
  if (e.status) return `http_${e.status}`;
  return 'other';
}

const DECAF = /(デカフェ|カフェインレス|ノンカフェイン|カフェインフリー|decaf|caffeine[- ]?free)/i;
const WHOLE = /(豆のまま|挽かない|ホールビーン|whole ?beans?|beans? only)/i;
// 挽き方：豆のまま → whole、粉 → ground、書かれていなければ null
export const grindOf = (title) => (!title ? null : WHOLE.test(title) ? 'whole' : isGround(title) ? 'ground' : null);

// 豆ごとに残す事実の項目（サイトの data/beans.json と同じ名前）
const ATTRS = ['name', 'country', 'region', 'maker', 'makerKind', 'producer', 'station', 'varieties', 'processGroups', 'processNote', 'altitude', 'roast', 'notes'];
const READ_FIELDS = ['country', 'region', 'maker', 'varieties', 'processGroups', 'altitude', 'roast', 'notes'];
const filled = (v) => v != null && v !== '' && !(Array.isArray(v) && !v.length);
const pick = (b) => Object.fromEntries(ATTRS.filter((k) => filled(b?.[k])).map((k) => [k, b[k]]));
export const readCount = (a) => READ_FIELDS.filter((k) => filled(a[k])).length;

// 容量の選択肢にグラムが無い商品（「Default Title」だけ）は、値段が1つに決まるときだけ、商品名（あれば説明の「内容量」も）から読む
function fallbackGrams(item) {
  const vs = item.variants || [];
  if (!vs.length || vs.some((v) => gramsOf(v.title)) || new Set(vs.map((v) => v.price)).size > 1) return null;
  const g = typeof rules.netGrams === 'function' ? rules.netGrams(item.name, item.text) : gramsOf(item.name);
  return g || null;
}

/**
 * 1回の収集の観測を集める。
 * @param conf      その日の shops.json
 * @param day       日本時間の日付（scripts/lib.mjs の today()）
 * @param only      1店だけの実行なら、その id
 * @param extractor 読み取りの版（例: rules:r3）
 * @param rulesVersion ルールの版（例: r3）
 * @param sigOf     キャッシュが今の商品の内容と合っているかを見る関数（collect.mjs の sigOf）
 * @param cache     読み取り済みのキャッシュ（collect.mjs の cache）
 * @param toAttrs   読み取り結果を、サイトと同じ形の項目にする関数（collect.mjs の toBean）
 * @param offline   通信なしでルール読み取りする関数
 */
export function createObserver({ conf, day, only = null, extractor, rulesVersion, sigOf, cache, toAttrs, offline }) {
  const started = Date.now();
  const target = (s) => !only || s.id === only;
  const shopRows = [];
  const itemRows = [];
  const seen = new Map(); // 商品キー → サイト用に読んだ結果
  const published = new Map(); // 商品キー → サイトに載せた（読みなおしを次回に回した豆は、前回の情報）
  const allowed = new Set();
  const done = new Set();

  const shopRow = (s, extra) => ({
    v: SCHEMA, date: day, shop: s.id, name: s.name || s.id, url: s.url || null, area: s.area || null,
    platform: null, status: null, error: null, reason: null, listed: null, recorded: 0, inStock: 0, published: 0,
    terms: termsSnapshot(s), ...extra,
  });

  for (const s of conf.shops || []) {
    if (!target(s)) continue;
    const g = dbGate(s);
    if (g.ok) allowed.add(s.id);
    else shopRows.push(shopRow(s, { status: 'excluded', reason: g.reason }));
  }

  function rowOf(shop, platform, item) {
    let x = seen.get(item.key);
    let how = 'site';
    let version = extractor;
    let attrs;
    const prevBean = published.get(item.key);
    const c = cache[item.key];
    if (x) {
      if (x.blocked || !x.is_coffee_beans) return null;
      attrs = pick(toAttrs(shop, item, x));
    } else if (prevBean && prevBean !== true) {
      // 読みなおしを次回に回し、前回の情報で載せた豆
      how = 'prev';
      version = null;
      attrs = pick(prevBean);
      x = c?.data && !c.data.blocked ? c.data : { is_coffee_beans: true, single_origin: true };
    } else {
      if (c?.data?.blocked) return null; // 商品ページが noindex だった
      if (c?.data && c.sig === sigOf(item)) { x = c.data; how = 'cache'; } else { x = offline(item); how = 'offline'; version = `rules:${rulesVersion}:offline`; }
      if (!x.is_coffee_beans) return null;
      attrs = pick(toAttrs(shop, item, x));
    }
    let variants;
    let inStock;
    if (item.variants) {
      const g0 = fallbackGrams(item);
      variants = item.variants.map((v) => {
        const grams = gramsOf(v.title) || g0;
        return {
          id: v.id ?? null,
          title: v.title || null,
          grams: grams || null,
          ...(grams && !gramsOf(v.title) ? { gramsFrom: 'product' } : {}), // 選択肢ではなく、商品名か説明の「内容量」から読んだ
          price: v.price > 0 ? v.price : null,
          compareAt: v.compareAt && v.compareAt > v.price ? v.compareAt : null,
          available: !!v.available,
          grind: grindOf(v.title),
        };
      });
      inStock = item.variants.some((v) => v.available);
    } else {
      variants = [{ id: null, title: null, grams: x.grams || null, price: x.price_yen || null, compareAt: null, available: !x.sold_out, grind: null }];
      inStock = !x.sold_out;
    }
    return {
      v: SCHEMA, date: day, shop: shop.id, key: item.key, url: item.url,
      productId: item.productId ?? null, publishedAt: item.publishedAt ?? null,
      ...attrs,
      single: x.single_origin !== false,
      decaf: DECAF.test(`${item.name}\n${item.productType || ''}\n${item.tags || ''}`),
      how, extractor: version, read: readCount(attrs),
      pageChecked: platform !== 'shopify' || !!c?.page,
      published: published.has(item.key),
      inStock,
      variants,
    };
  }

  return {
    // サイト用に読んだ結果（キャッシュから取ったものも含む）
    saw(key, x) { seen.set(key, x); },
    // サイトに載せた。読みなおしを次回に回して前回の情報で載せたときは、その前回の豆を渡す
    published(key, prevBean) { published.set(key, prevBean || true); },
    // 1店の一覧を最後まで扱えた。ここで失敗しても、サイトの収集は止めない（その店を DB の失敗として残す）
    shopDone(shop, platform, items) {
      if (!allowed.has(shop.id)) return;
      done.add(shop.id);
      try {
        const rows = items.map((item) => rowOf(shop, platform, item)).filter(Boolean);
        shopRows.push(shopRow(shop, {
          status: 'ok', platform, listed: items.length, recorded: rows.length,
          inStock: rows.filter((r) => r.inStock).length, published: rows.filter((r) => r.published).length,
        }));
        itemRows.push(...rows);
      } catch (e) {
        shopRows.push(shopRow(shop, { status: 'error', platform, error: { kind: 'db', message: `観測を組み立てられませんでした: ${String(e?.message || '').slice(0, 150)}` } }));
      }
    },
    // 1店の取得に失敗した（豆の行は書かない。7日間の引き継ぎはサイトだけの処理）
    shopFailed(shop, e) {
      if (!allowed.has(shop.id)) return;
      done.add(shop.id);
      shopRows.push(shopRow(shop, { status: 'error', error: { kind: errorKind(e), message: String(e?.message || '').slice(0, 200) } }));
    },
    summary() {
      const n = (st) => shopRows.filter((s) => s.status === st).length;
      return { ok: n('ok'), error: n('error'), excluded: n('excluded'), items: itemRows.length };
    },
    // 観測をファイルに書き出す。公開リポジトリの data/ には書かない
    async save(file, { forbidDir } = {}) {
      const abs = path.resolve(file);
      if (forbidDir && (abs + path.sep).startsWith(path.resolve(forbidDir) + path.sep)) {
        throw new Error('豆の販売情報DBの観測を data/ の中には書けません（公開リポジトリにコミットされるため）。DB_OBSERVE に別の場所を指定してください');
      }
      for (const s of conf.shops || []) { // サイトの収集で扱わなかった DB 対象のお店（通常は起きない）
        if (allowed.has(s.id) && !done.has(s.id)) shopRows.push(shopRow(s, { status: 'skipped', reason: 'この回の収集で扱わなかった' }));
      }
      const run = {
        v: SCHEMA, day, at: new Date(started).toISOString(), seconds: Math.round((Date.now() - started) / 1000),
        commit: process.env.GITHUB_SHA || null, runId: process.env.GITHUB_RUN_ID || null, attempt: process.env.GITHUB_RUN_ATTEMPT || null,
        event: process.env.GITHUB_EVENT_NAME || 'local', rules: rulesVersion, extractor, only: only || null,
      };
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, JSON.stringify({ schema: SCHEMA, run, shops: shopRows, items: itemRows }), 'utf8');
      return this.summary();
    },
  };
}
