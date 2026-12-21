/*
  豆の販売情報DB：観測ログから表を作りなおす（npm run db:build）

  観測ログ（runs / shops / items）は書きかえず、ここで作る表はすべて毎回作りなおす。
    tables/clean/   整えた表（店・豆・価格の履歴）……………… 店が分かる
    tables/shops/   使う表のうち、店ごとの表 ……………………… 店が分かる
    tables/market/  使う表のうち、店が特定されない集計 ……… 3店以上いる区分だけ
    exports/        上の表の Excel 用（日本語の見出し・BOM 付き）と、日ごとの観測（Power Query でフォルダごと読める）

  決まりごと
    ・100g あたりの価格は、同じ容量帯の中だけで比べる。豆のまま（か書かれていない）の、在庫がある容量だけを使う
    ・1つの豆は、月（または期間）ごとに1つの値（その間の 100g あたり価格の中央値）として数える。長く並んでいる豆が重くならないように
    ・「一覧から消えた」は、その店を取得できた日に、3回続けて一覧に無かったときだけ。取得できなかった日は数えない
    ・バックフィル（サイトに載せた豆だけ・最小容量の価格だけ）の日は、一覧に無い豆を「在庫切れ」とみなし、「消えた」の判定には使わない
    ・「棚にあった期間」は、7日より短い在庫切れのあと同じロットのまま在庫が戻ったら、区切らずに続けて数える（一時的な品切れで短く見えないように）
    ・品ぞろえの偏りは、値が読めた豆の中で比べる。値が読めなかった豆（不明）の割合は、別の行に出す
*/
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { allDays, readDay, fileOf } from './store.mjs';
import { normalizeRow, bandOf, per100, NORMALIZE_VERSION } from './normalize.mjs';
import { toCSV } from './csv.mjs';

export const MIN_SHOPS = 3; // 店が特定されない集計に出す区分の、最低の店数
export const GONE_AFTER = 3; // 取得できた日に、この回数続けて一覧に無ければ「一覧から消えた」
export const WINDOW_DAYS = 90; // 値付けシート用の相場と、店別の比較に使う期間（最後の記録日までの日数）
export const RESTOCK_GAP = 7; // 在庫切れがこの日数より短いうちに同じロットのまま戻ったら、「棚にあった期間」を区切らずに続ける

const ALL = '（すべて）';
const UNKNOWN = '不明';
const addDays = (day, n) => new Date(Date.parse(day) + n * 864e5).toISOString().slice(0, 10);
const daysDiff = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5);
const monthOf = (d) => d.slice(0, 7);
const jstDate = (iso) => (iso && !Number.isNaN(Date.parse(iso)) ? new Date(Date.parse(iso) + 9 * 3600e3).toISOString().slice(0, 10) : null);
const empty = (v) => v == null || v === '' || (Array.isArray(v) && !v.length);
const sameVal = (a, b) => (Array.isArray(a) ? [...a].sort().join('|') === [...b].sort().join('|') : a === b);
const round1 = (x) => (x == null ? null : Math.round(x * 10) / 10);

function quant(sorted, p) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}
export function summarize(values) {
  const s = [...values].sort((a, b) => a - b);
  const r = (x) => (x == null ? null : Math.round(x));
  return { n: s.length, min: r(s[0]), q1: r(quant(s, 0.25)), median: r(quant(s, 0.5)), q3: r(quant(s, 0.75)), max: r(s[s.length - 1]) };
}
const median = (values) => quant([...values].sort((a, b) => a - b), 0.5);

const HOW_RANK = { site: 3, cache: 3, prev: 2, backfill: 2, offline: 1 };

/* ---------- 表の定義（列名・日本語の見出し・説明） ---------- */
const C = (key, ja, desc) => ({ key, ja, desc });
const SEG_COLS = [
  C('band', '容量帯', '袋の容量の区分（〜150g／151〜300g／301〜600g／601g〜）。100g あたりの価格は同じ容量帯の中だけで比べる'),
  C('single', 'シングル/ブレンド', 'シングルオリジンかブレンドか'),
  C('country', '国', '生産国'),
  C('process', '精製の区分', 'ウォッシュト・ナチュラル・ハニー・特殊発酵・嫌気性・スマトラ式・複数'),
  C('roast', '焙煎度', '浅煎り〜深煎り（お店が書いているときだけ）'),
];
const STAT_COLS = [
  C('shops', '店数', 'この区分に豆がある店の数'),
  C('beans', '豆数', 'この区分の豆の数（1つの豆を1回だけ数える）'),
  C('median', '中央値', '100g あたりの税込価格（円）の中央値'),
  C('q1', '第1四分位', '100g あたりの価格の第1四分位（円）'),
  C('q3', '第3四分位', '100g あたりの価格の第3四分位（円）'),
  C('min', '最小', '100g あたりの価格の最小（円）'),
  C('max', '最大', '100g あたりの価格の最大（円）'),
];

export const TABLES = [
  {
    id: 'clean/shops', ja: '整えた表/店', about: '店ごとに1行。最初と最後に取得できた日、規約の状態の履歴',
    cols: [
      C('shop', '店ID', 'shops.json の id'), C('name', '店名', ''), C('url', 'URL', ''), C('area', '地域', 'お店の所在地（分かれば）'),
      C('platform', '仕組み', 'shopify（products.json から）か html（一覧ページから）'),
      C('first_ok', '最初に取得できた日', ''), C('last_ok', '最後に取得できた日', ''),
      C('first_full', '一覧をすべて記録し始めた日', 'これより前はバックフィル（サイトに載せた豆だけ）'),
      C('days_ok', '取得できた日数', ''), C('days_error', '取得できなかった日数', ''), C('days_excluded', '対象外の日数', '規約や停止で DB に入れなかった日'),
      C('last_status', '最新の状態', 'ok（取得できた）・error（取得できなかった）・excluded（対象外）'), C('last_reason', '対象外の理由', ''),
      C('last_date', '最新の記録日', ''),
      C('terms_status', '規約_自動収集', 'ok（禁止なし）・permission（許諾あり）など'), C('terms_commercial', '規約_情報の商業利用', 'ok（禁止なし）・ng（禁止）・review（未確認）'),
      C('terms_permission', '規約_許諾あり', ''), C('terms_eye_checked', '規約_目で確認済み', '「お店の管理」で「規約を確認した」を記録した'),
      C('terms_checked_at', '規約_確認日', ''), C('terms_history', '規約の状態の履歴', '変わった日ごとに「日付 自動収集/商業利用/目で確認」'),
    ],
  },
  {
    id: 'clean/beans', ja: '整えた表/豆', about: '豆（商品キー）と属性の版ごとに1行。初めて見た日・在庫切れ・終売と、そろえた属性',
    cols: [
      C('key', '商品キー', '「店ID:商品のハンドル」。サイトの豆の id と同じ'), C('version', '属性の版', '同じ URL で別のロットに変わったら 2, 3… と上がる（目安）'),
      C('shop', '店ID', ''), C('name', '商品名', '最後に見た名前'), C('url', 'URL', ''),
      C('first_seen', '初めて見た日', 'この版を初めて観測した日'), C('last_seen', '最後に一覧で見た日', ''),
      C('last_in_stock', '最後に在庫があった日', ''), C('out_of_stock_since', '在庫切れになった日', '今も在庫切れなら、その始まりの日'),
      C('gone_since', '一覧から消えた日', '取得できた日に3回続けて一覧に無かったとき、最初に無かった日'),
      C('status', '状態', '在庫あり・在庫切れ・終売（一覧から消えた）・別ロットへ（古い版）'),
      C('new_arrival', '新入荷として数えた', '店の記録を始めた日より後に、初めて在庫ありで現れた'),
      C('country', '国', ''), C('area', '地域区分', 'アフリカ・中米・カリブ・南米・アジア・太平洋・中東・その他'), C('region', '生産地域', ''),
      C('maker', '農園など', '農園・精製所・生産者のうち最も具体的なもの'), C('maker_kind', '農園などの種類', ''), C('producer', '生産者', ''), C('station', '精製所', ''),
      C('varieties', '品種', ''), C('process_groups', '精製', ''), C('process_category', '精製の区分', ''), C('process_note', '精製の補足', ''),
      C('altitude', '標高', 'お店の書き方のまま（そろえたもの）'), C('altitude_min', '標高_下限', 'm'), C('altitude_max', '標高_上限', 'm'), C('altitude_mid', '標高_中央', 'm'),
      C('roast', '焙煎度', ''), C('roast_stage', '焙煎度の段階', '1 浅煎り 〜 5 深煎り'), C('harvest_year', '収穫年', '商品名に年が書かれているときだけ'),
      C('single', 'シングルオリジン', ''), C('decaf', 'デカフェ', ''), C('notes', '風味', ''), C('flavor_groups', '風味の分類', 'fruity・citrus・floral・tea・choco'),
      C('published_days', 'サイトに載せた日数', ''), C('observed_days', '観測した日数', ''),
      C('read_max', '読めた項目の数', '国・地域・農園など・品種・精製・標高・焙煎度・風味のうち、読めた数（最大8）'),
      C('how', '読み取り方法', 'site（サイト用に読んだ）・cache（キャッシュ）・offline（一覧だけで読んだ）・prev（前回の情報）・backfill'),
      C('source', '記録の種類', 'live（毎日の観測）・backfill（過去のサイトのデータ）・both'),
    ],
  },
  {
    id: 'clean/price_history', ja: '整えた表/価格の履歴', about: 'バリエーションごとに、価格・セール前の価格・在庫が同じだった期間',
    cols: [
      C('key', '商品キー', ''), C('shop', '店ID', ''), C('variant_id', 'バリエーションID', 'Shopify のバリエーションID（バックフィルは min:容量）'),
      C('variant', 'バリエーション', '容量・挽き方などの選択肢の名前'), C('grams', '容量g', ''), C('band', '容量帯', ''), C('grind', '挽き方', 'whole（豆のまま）・ground（粉）・空（書かれていない）'),
      C('price', '価格', '税込（円）'), C('compare_at', 'セール前の価格', ''), C('price_per_100g', '100gあたり', '円'), C('available', '在庫', ''),
      C('start', '開始日', ''), C('end', '終了日', 'この状態を最後に観測した日'), C('days', '観測日数', ''), C('ongoing', '続いている', '最後の記録日まで同じ状態'),
      C('source', '記録の種類', 'live・backfill（最小容量の価格だけ）'),
    ],
  },
  {
    id: 'market/price_dist_monthly', ja: '市場/価格の分布_月別', about: '月×区分ごとの、100g あたり価格の分布。3店以上いる区分だけ',
    cols: [C('month', '月', ''), C('grouping', '区分の組み合わせ', ''), ...SEG_COLS, ...STAT_COLS],
  },
  {
    id: 'market/price_changes_monthly', ja: '市場/価格の変化_月別', about: '同じ商品・同じ容量で比べた値上げ・値下げ（品ぞろえの入れかわりの影響を除く）。3店以上いる区分だけ',
    cols: [
      C('month', '月', ''), C('grouping', '区分', '全体・国・精製の区分'), C('value', '値', ''),
      C('comparable', '比べたバリエーション数', 'この月に、前回の観測と価格を比べられたバリエーション'), C('shops', '店数', ''),
      C('ups', '値上げ', '件数'), C('downs', '値下げ', '件数（セールの開始は除く）'), C('sale_starts', 'セール開始', 'セール前の価格を付けて下げた'), C('sale_ends', 'セール終了', ''),
      C('median_change_pct', '変化率の中央値', '値上げ・値下げの変化率（%）の中央値'), C('median_up_pct', '値上げ率の中央値', '%'), C('median_down_pct', '値下げ率の中央値', '%'),
    ],
  },
  {
    id: 'market/assortment_monthly', ja: '市場/品ぞろえの動き_月別', about: '月ごとの新入荷・再入荷・在庫切れ・一覧から消えた件数。3店以上の月だけ',
    cols: [
      C('month', '月', ''), C('shops_observed', '取得できた店数', ''), C('beans_active', '在庫があった豆', 'その月に1日でも在庫があった豆の数'),
      C('new_arrivals', '新入荷', ''), C('restocks', '再入荷', ''), C('out_of_stock', '在庫切れ', '在庫あり→在庫切れになった件数'), C('discontinued', '一覧から消えた', '終売の目安'),
    ],
  },
  {
    id: 'market/assortment_mix_monthly', ja: '市場/品ぞろえの構成_月別', about: '月ごとの、在庫があった豆の国・精製などの構成比。2店以下の値は「その他」にまとめる',
    cols: [
      C('month', '月', ''), C('dimension', '見方', '国・地域区分・精製の区分・焙煎度・シングル/ブレンド'), C('value', '値', ''),
      C('beans', '豆数', ''), C('shops', '店数', ''), C('share_pct', '構成比', '%'),
    ],
  },
  {
    id: 'market/shelf_days_summary', ja: '市場/棚にあった日数', about: '入荷から在庫切れ・終売までの日数（売れ行きの目安）。7日より短い一時的な在庫切れは区切らない。3店以上いる区分だけ',
    cols: [
      C('grouping', '区分', '全体・国・精製の区分・地域区分'), C('value', '値', ''), C('spells', '件数', '入荷から在庫切れ・終売までを見届けた件数'), C('shops', '店数', ''),
      C('median_days', '日数の中央値', ''), C('q1_days', '日数_第1四分位', ''), C('q3_days', '日数_第3四分位', ''),
      C('censored', '見届けていない件数', '記録を始める前からあった、今も在庫がある、または在庫切れになって7日たっていない（中央値には入れていない）'),
    ],
  },
  {
    id: 'market/pricing_sheet', ja: '市場/値付けシート用の相場', about: '直近90日の、区分ごとの 100g あたり価格の相場。3店以上いる区分だけ。細かい区分で足りなければ粗い区分を見る',
    cols: [
      C('level', '区分の細かさ', '国×精製×焙煎度 → 国×精製 → 国 → 精製 → 焙煎度 → 容量帯のみ'), ...SEG_COLS, ...STAT_COLS,
      C('from', '集計の開始日', ''), C('to', '集計の終了日', ''),
    ],
  },
  {
    id: 'shops/shop_price_position', ja: '店別/価格の位置', about: '直近90日の、店ごとの 100g あたり価格と、同じ区分の市場（その店を除く）の中央値との差・順位',
    cols: [
      C('shop', '店ID', ''), C('band', '容量帯', ''), C('dimension', '見方', '全体・国・精製の区分・焙煎度・ブレンド'), C('value', '値', ''),
      C('shop_beans', '店の豆数', ''), C('shop_median', '店の中央値', '100g あたり（円）'),
      C('others_median', 'ほかの店の中央値', 'その店を除いた市場の中央値'), C('others_shops', 'ほかの店数', ''), C('others_beans', 'ほかの店の豆数', ''),
      C('diff_pct', '市場との差', '%（プラスは市場より高い）'), C('rank', '安い順の順位', '1 がいちばん安い'), C('shops_in_segment', '区分の店数', ''),
      C('from', '集計の開始日', ''), C('to', '集計の終了日', ''),
    ],
  },
  {
    id: 'shops/shop_assortment_mix', ja: '店別/品ぞろえの偏り', about: '直近90日に在庫があった豆の構成比を、市場全体と比べる。値が読めた豆の中で比べ、読めなかった豆の割合は「不明」の行に出す',
    cols: [
      C('shop', '店ID', ''), C('dimension', '見方', ''), C('value', '値', '「不明」は、値が読めなかった豆'), C('shop_beans', '店の豆数', ''),
      C('shop_share_pct', '店の構成比', '%。値が読めた豆の中での割合（「不明」の行は、店の豆全体のうち読めなかった割合）'),
      C('market_share_pct', '市場の構成比', '%。店の構成比と同じ数え方'), C('diff_pt', '差', 'ポイント（プラスは市場より多い。「不明」の行は空）'),
      C('from', '集計の開始日', ''), C('to', '集計の終了日', ''),
    ],
  },
  {
    id: 'shops/shelf_days', ja: '店別/棚にあった日数', about: '豆ごとの、在庫があった期間（入荷 → 在庫切れ・終売）。7日より短い在庫切れのあと同じロットのまま戻ったら、同じ期間として続ける',
    cols: [
      C('key', '商品キー', ''), C('version', '属性の版', ''), C('shop', '店ID', ''), C('name', '商品名', ''), C('country', '国', ''), C('process_category', '精製の区分', ''),
      C('start', '在庫ありになった日', ''), C('end', '在庫がなくなった日', '空なら今も在庫あり'), C('days', '日数', ''),
      C('stockouts', '途中の在庫切れ', '期間の途中にはさんだ、7日より短い在庫切れの回数'),
      C('left_censored', '記録を始める前から', 'はいなら、本当の入荷日は分からない'),
      C('right_censored', '終わりが決まっていない', '今も在庫がある、または在庫切れになって7日たっていない（また戻るかもしれない）'),
      C('end_reason', '終わり方', 'oos（在庫切れ）・gone（一覧から消えた）・lot（別のロットに変わった）'),
      C('approx', '目安', 'はいなら、始まりか終わりがバックフィル（サイトに載ったかどうか）からの推定。市場の集計には入れない'),
    ],
  },
  {
    id: 'shops/data_quality_daily', ja: '店別/データの質_日別', about: '日・店ごとの取得結果と、項目が読めた割合・容量が分かった割合',
    cols: [
      C('date', '日付', ''), C('shop', '店ID', ''), C('status', '状態', 'ok・error・excluded'), C('error_kind', '失敗の種類', 'busy（429）・server・timeout・robots・noindex・currency など'),
      C('reason', '対象外の理由', ''), C('source', '記録の種類', 'live・backfill'), C('listed', '一覧の件数', 'グッズを除いた商品の数'), C('recorded', '記録した豆', ''),
      C('in_stock', '在庫ありの豆', ''), C('published', 'サイトに載せた豆', ''), C('read_pct', '項目が読めた割合', '%（8項目のうち読めた数の平均）'),
      C('grams_pct', '容量が分かった割合', '%（バリエーションのうち）'), C('how_site', '読み取り_site', ''), C('how_cache', '読み取り_cache', ''),
      C('how_offline', '読み取り_offline', ''), C('how_prev', '読み取り_prev', ''), C('how_backfill', '読み取り_backfill', ''),
    ],
  },
];

// 日ごとの観測（Excel・Power Query 用）。バリエーションごとに1行
export const OBS_COLS = [
  C('date', '日付', ''), C('shop', '店ID', ''), C('shop_name', '店名', ''), C('key', '商品キー', ''), C('name', '商品名', ''), C('url', 'URL', ''),
  C('country', '国', ''), C('area', '地域区分', ''), C('region', '生産地域', ''), C('maker', '農園など', ''), C('varieties', '品種', ''),
  C('process_groups', '精製', ''), C('process_category', '精製の区分', ''), C('roast', '焙煎度', ''), C('altitude', '標高', ''), C('notes', '風味', ''),
  C('single', 'シングルオリジン', ''), C('decaf', 'デカフェ', ''), C('variant_id', 'バリエーションID', ''), C('variant', 'バリエーション', ''),
  C('grams', '容量g', ''), C('band', '容量帯', ''), C('grind', '挽き方', ''), C('price', '価格', '税込（円）'), C('compare_at', 'セール前の価格', ''),
  C('price_per_100g', '100gあたり', '円'), C('available', '在庫', 'このバリエーションの在庫'), C('in_stock', '豆として在庫あり', 'どれかのバリエーションに在庫がある'),
  C('published', 'サイトに載せた', ''), C('how', '読み取り方法', ''), C('read', '読めた項目の数', ''), C('page_checked', '商品ページを確かめた', 'noindex でないことを確かめたことがある'),
  C('source', '記録の種類', 'live・backfill'),
];

/* ---------- 書き出し（中身が同じなら書きなおさない） ---------- */
async function writeIfChanged(file, text) {
  try {
    if ((await readFile(file, 'utf8')) === text) return false;
  } catch { /* 無ければ書く */ }
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text, 'utf8');
  return true;
}

/* ---------- 本体 ---------- */
/**
 * @param write  false なら、ファイルを書かずに表だけ返す（db:report・db:compare）
 * @param daily  false なら、日ごとの観測（exports/観測）を書かない。お店が増えて重くなったら、
 *               Actions では DB_EXPORT_DAILY=0 にして、手元の db:build でだけ作る（docs/database.md）
 */
export async function build(dir, { write = true, daily = process.env.DB_EXPORT_DAILY !== '0' } = {}) {
  const days = await allDays(dir);
  const lastDay = days[days.length - 1] || null;
  const windowFrom = lastDay ? [addDays(lastDay, -(WINDOW_DAYS - 1)), days[0]].sort()[1] : null; // 記録が90日に満たなければ、最初の記録日から

  const shopState = new Map();
  const keyState = new Map();
  const varState = new Map();
  const monthRep = new Map();
  const windowRep = new Map();
  const windowActive = new Map();
  const months = new Map();
  const events = [];
  const spells = [];
  const quality = [];
  // 日ごとの観測（Excel 用）は、元の観測ログか辞書の版が変わった日だけ作りなおす
  const manifestFile = path.join(dir, 'tables', '_build.json');
  let manifest = {};
  if (write) {
    try { manifest = JSON.parse(await readFile(manifestFile, 'utf8')); } catch { /* 初めて */ }
  }
  const sources = daily ? {} : { ...(manifest.sources || {}) }; // 日ごとの観測を作らないときは、前回の控えをそのまま残す

  const monthAcc = (m) => {
    if (!months.has(m)) months.set(m, { shops: new Set(), active: new Map(), new: 0, restock: 0, oos: 0, gone: 0, comparable: new Map() });
    return months.get(m);
  };
  // 在庫があった期間。バックフィルの日に決まった始まり・終わりは、サイトに載ったかどうかからの推定なので「目安」の印を付ける。
  // 在庫切れになっても、すぐには閉じない（K.paused）。RESTOCK_GAP 日より短いうちに同じロットのまま戻れば、同じ期間として続ける
  const openSpell = (K, day, leftCensored, approx) => {
    K.spell = { key: K.key, version: K.versions.length, shop: K.shop, start: day, leftCensored, approx: !!approx, stockouts: 0 };
  };
  const endSpell = (sp, end, reason, rightCensored = false) => {
    spells.push({ ...sp, end, days: daysDiff(sp.start, end), rightCensored, endReason: reason });
  };
  const flushPause = (K) => { // 在庫切れのまま戻らなかった：在庫切れになった日で閉じる
    if (!K.paused) return;
    const { pausedAt, ...sp } = K.paused;
    endSpell(sp, pausedAt, 'oos');
    K.paused = null;
  };
  const closeSpell = (K, day, reason, approx) => {
    flushPause(K);
    if (!K.spell) return;
    endSpell({ ...K.spell, approx: K.spell.approx || !!approx }, day, reason);
    K.spell = null;
  };
  const pauseSpell = (K, day, approx) => {
    if (!K.spell) return;
    K.paused = { ...K.spell, approx: K.spell.approx || !!approx, pausedAt: day };
    K.spell = null;
  };
  const resumeOrOpenSpell = (K, day, approx) => {
    if (K.paused && daysDiff(K.paused.pausedAt, day) < RESTOCK_GAP) {
      const { pausedAt, ...sp } = K.paused;
      K.spell = { ...sp, approx: sp.approx || !!approx, stockouts: sp.stockouts + 1 };
      K.paused = null;
      return;
    }
    flushPause(K);
    openSpell(K, day, false, approx);
  };

  for (const day of days) {
    const { shops: srows, items: irows } = await readDay(dir, day);
    const month = monthOf(day);
    const byShop = new Map();
    for (const r of irows) { if (!byShop.has(r.shop)) byShop.set(r.shop, []); byShop.get(r.shop).push(r); }
    const shopName = new Map(srows.map((s) => [s.shop, s.name]));
    const exportRows = write && daily ? [] : null;

    for (const s of srows) {
      if (!shopState.has(s.shop)) {
        shopState.set(s.shop, { shop: s.shop, keys: new Set(), firstOk: null, lastOk: null, firstFull: null, daysOk: 0, daysError: 0, daysExcluded: 0, termsHistory: [] });
      }
      const st = shopState.get(s.shop);
      Object.assign(st, { name: s.name, url: s.url, area: s.area || st.area || null, lastStatus: s.status, lastReason: s.reason || null, lastDate: day, terms: s.terms || st.terms });
      if (s.platform) st.platform = s.platform;
      const t = s.terms || {};
      const sig = `${t.status || '-'}/${t.commercial || '-'}${t.permission ? '/許諾' : ''}/${t.eyeChecked ? '目視確認済み' : '目視未確認'}`;
      if (st.termsHistory.at(-1)?.sig !== sig) st.termsHistory.push({ date: day, sig });
      const full = !s.backfill;
      const rows = s.status === 'ok' ? byShop.get(s.shop) || [] : [];
      const q = {
        date: day, shop: s.shop, status: s.status, error_kind: s.error?.kind || null, reason: s.reason || null, source: full ? 'live' : 'backfill',
        listed: s.listed ?? null, recorded: rows.length, in_stock: 0, published: 0, read_pct: null, grams_pct: null,
        how_site: 0, how_cache: 0, how_offline: 0, how_prev: 0, how_backfill: 0,
      };
      if (s.status === 'error') st.daysError++;
      else if (s.status === 'excluded') st.daysExcluded++;
      if (s.status !== 'ok') { quality.push(q); continue; }

      st.daysOk++;
      if (!st.firstOk) st.firstOk = day;
      st.lastOk = day;
      if (full && !st.firstFull) st.firstFull = day;
      const M = monthAcc(month);
      M.shops.add(s.shop);

      // 一覧に無かった豆
      const present = new Set(rows.map((r) => r.key));
      for (const k of st.keys) {
        if (present.has(k)) continue;
        const K = keyState.get(k);
        if (K.goneSince) continue;
        if (full) {
          K.missing++;
          if (K.missing === 1) K.missingFrom = day;
          if (K.missing === GONE_AFTER) {
            K.goneSince = K.missingFrom;
            monthAcc(monthOf(K.missingFrom)).gone++;
            closeSpell(K, K.missingFrom, 'gone');
            K.inStock = false;
          }
        } else if (K.inStock) { // バックフィルの日：サイトに載っていなければ在庫切れとみなす
          K.inStock = false;
          K.oosSince = day;
          M.oos++;
          pauseSpell(K, day, true);
        }
      }

      let readSum = 0;
      let vTotal = 0;
      let vGrams = 0;
      for (const r of rows) {
        const n = normalizeRow(r);
        const how = r.how || 'site';
        q[`how_${how}`] = (q[`how_${how}`] || 0) + 1;
        readSum += r.read || 0;
        if (r.inStock) q.in_stock++;
        if (r.published) q.published++;

        // 豆の状態
        let K = keyState.get(r.key);
        const isNew = !K;
        if (isNew) {
          K = { key: r.key, shop: r.shop, versions: [], missing: 0, missingFrom: null, goneSince: null, inStock: false, everInStock: false, oosSince: null, lastInStock: null, spell: null, paused: null, sources: new Set(), last: null };
          keyState.set(r.key, K);
          st.keys.add(r.key);
        }
        K.name = r.name || K.name;
        K.url = r.url || K.url;
        K.lastSeen = day;
        K.sources.add(full ? 'live' : 'backfill');
        if (K.goneSince) { K.goneSince = null; } // 一度消えたと判定した豆が、また一覧に出てきた
        K.missing = 0;
        K.missingFrom = null;

        // 属性の版（同じ URL で別のロットに変わったか。目安）
        const comparable = how !== 'offline';
        let V = K.versions.at(-1);
        const lotChange = !!V && comparable && !!K.last && isLotChange(K.last, n, r.extractor);
        if (!V || lotChange) {
          if (lotChange) closeSpell(K, day, 'lot', !full);
          V = { index: K.versions.length + 1, firstSeen: day, lastSeen: day, best: null, publishedDays: 0, observedDays: 0, newArrival: false };
          K.versions.push(V);
          if (lotChange && r.inStock) { V.newArrival = true; M.new++; } // 同じ URL の新しいロットは、新入荷として数える
        }
        if (comparable) K.last = { n, ext: r.extractor || null };
        V.lastSeen = day;
        V.observedDays++;
        if (r.published) V.publishedDays++;
        const cand = { n, name: r.name, read: r.read || 0, how, rank: HOW_RANK[how] || 1, date: day };
        if (!V.best || cand.rank > V.best.rank || (cand.rank === V.best.rank && cand.read >= V.best.read)) V.best = cand;

        // 在庫の動き
        if (r.inStock) {
          const publishedDay = jstDate(r.publishedAt);
          if (isNew) {
            // 店の記録を始めた日より後に初めて現れた豆だけを新入荷とする（お店の公開日が記録の開始より前なら、前からあった豆）
            const afterStart = day > st.firstOk && (!full || day > st.firstFull);
            V.newArrival = afterStart && !(publishedDay && publishedDay < st.firstOk);
            if (V.newArrival) M.new++;
            openSpell(K, day, !V.newArrival, !full);
          } else if (lotChange) {
            if (!K.spell) openSpell(K, day, false, !full);
          } else if (!K.inStock) {
            if (!K.everInStock && publishedDay && publishedDay >= st.firstOk && day > st.firstOk) { V.newArrival = true; M.new++; } else M.restock++;
            resumeOrOpenSpell(K, day, !full);
          }
          K.inStock = true;
          K.everInStock = true;
          K.lastInStock = day;
          K.oosSince = null;
          M.active.set(r.key, r.shop);
          if (day >= windowFrom) windowActive.set(r.key, { shop: r.shop, v: K.versions.length });
        } else {
          if (K.inStock) { M.oos++; pauseSpell(K, day, !full); }
          if (K.inStock || isNew) K.oosSince = day;
          K.inStock = false;
        }

        // バリエーション：価格の履歴・値上げ値下げ・100g あたりの価格
        for (const v of r.variants || []) {
          vTotal++;
          if (v.grams) vGrams++;
          const vid = full ? `${r.key}#${v.id ?? `t:${v.title ?? ''}|g:${v.grams ?? ''}`}` : `${r.key}#min|${v.grams ?? ''}`;
          let VS = varState.get(vid);
          if (!VS) {
            VS = { vid, key: r.key, shop: r.shop, variantId: full ? (v.id ?? null) : `min:${v.grams ?? ''}`, source: full ? 'live' : 'backfill', cur: null, intervals: [], lastPrice: null, lastCompare: null };
            varState.set(vid, VS);
          }
          Object.assign(VS, { title: v.title ?? null, grams: v.grams ?? null, grind: v.grind ?? null });
          const state = { price: v.price ?? null, compareAt: v.compareAt ?? null, available: !!v.available };
          if (VS.cur && VS.cur.price === state.price && VS.cur.compareAt === state.compareAt && VS.cur.available === state.available) {
            VS.cur.end = day;
            VS.cur.days++;
          } else {
            if (VS.cur) VS.intervals.push(VS.cur);
            VS.cur = { ...state, start: day, end: day, days: 1 };
          }
          if (v.price != null) {
            if (VS.lastPrice != null) {
              M.comparable.set(vid, r.shop);
              if (v.price !== VS.lastPrice) {
                const old = VS.lastPrice;
                let kind = v.price > old ? 'up' : 'down';
                if (kind === 'down' && v.compareAt && v.compareAt >= old) kind = 'sale_start';
                else if (kind === 'up' && VS.lastCompare && VS.lastCompare >= v.price) kind = 'sale_end';
                events.push({ date: day, month, key: r.key, shop: r.shop, vid, v: K.versions.length, old, now: v.price, kind, pct: ((v.price - old) / old) * 100 });
              }
            }
            VS.lastPrice = v.price;
            VS.lastCompare = v.compareAt ?? null;
          }
          const p100 = v.available && v.grind !== 'ground' ? per100(v.price, v.grams) : null;
          if (p100 != null) {
            const band = bandOf(v.grams);
            const mk = `${month}|${r.key}|${band}`;
            if (!monthRep.has(mk)) monthRep.set(mk, { month, key: r.key, shop: r.shop, band, vals: [], v: 0 });
            const mr = monthRep.get(mk);
            mr.vals.push(p100);
            mr.v = K.versions.length;
            if (day >= windowFrom) {
              const wk = `${r.key}|${band}`;
              if (!windowRep.has(wk)) windowRep.set(wk, { key: r.key, shop: r.shop, band, vals: [], v: 0 });
              const wr = windowRep.get(wk);
              wr.vals.push(p100);
              wr.v = K.versions.length;
            }
          }
          exportRows?.push({
            date: day, shop: r.shop, shop_name: shopName.get(r.shop) || null, key: r.key, name: r.name || null, url: r.url || null,
            country: n.country, area: n.area, region: n.region, maker: n.maker, varieties: n.varieties, process_groups: n.processGroups,
            process_category: n.processCategory, roast: n.roast, altitude: n.altitude, notes: n.notes, single: n.single, decaf: n.decaf,
            variant_id: v.id ?? null, variant: v.title ?? null, grams: v.grams ?? null, band: bandOf(v.grams), grind: v.grind ?? null,
            price: v.price ?? null, compare_at: v.compareAt ?? null, price_per_100g: per100(v.price, v.grams), available: !!v.available,
            in_stock: !!r.inStock, published: !!r.published, how, read: r.read ?? null, page_checked: !!r.pageChecked, source: full ? 'live' : 'backfill',
          });
        }
      }
      q.read_pct = rows.length ? round1((readSum / rows.length / 8) * 100) : null;
      q.grams_pct = vTotal ? round1((vGrams / vTotal) * 100) : null;
      quality.push(q);
    }
    if (exportRows) await writeObservations(dir, day, exportRows, manifest, sources);
  }

  // 最後の記録日まで続いている期間を閉じる
  for (const K of keyState.values()) {
    const lastOk = shopState.get(K.shop)?.lastOk || lastDay;
    if (K.paused) {
      // 在庫切れになって RESTOCK_GAP 日たっていなければ、また戻るかもしれないので、終わりは決めない
      const { pausedAt, ...sp } = K.paused;
      endSpell(sp, pausedAt, 'oos', daysDiff(pausedAt, lastOk) < RESTOCK_GAP);
      K.paused = null;
    }
    if (K.spell) {
      spells.push({ ...K.spell, end: null, days: daysDiff(K.spell.start, lastOk), rightCensored: true, endReason: null });
      K.spell = null;
    }
  }
  const attrsOf = (key, v) => keyState.get(key)?.versions[Math.max(0, (v || 1) - 1)]?.best?.n || {};

  const tables = {};
  /* 整えた表：店 */
  tables['clean/shops'] = [...shopState.values()].sort((a, b) => (a.shop < b.shop ? -1 : 1)).map((st) => ({
    shop: st.shop, name: st.name, url: st.url, area: st.area, platform: st.platform || null,
    first_ok: st.firstOk, last_ok: st.lastOk, first_full: st.firstFull, days_ok: st.daysOk, days_error: st.daysError, days_excluded: st.daysExcluded,
    last_status: st.lastStatus, last_reason: st.lastReason, last_date: st.lastDate,
    terms_status: st.terms?.status ?? null, terms_commercial: st.terms?.commercial ?? null, terms_permission: !!st.terms?.permission,
    terms_eye_checked: !!st.terms?.eyeChecked, terms_checked_at: st.terms?.checkedAt ?? null,
    terms_history: st.termsHistory.map((h) => `${h.date} ${h.sig}`).join('; '),
  }));

  /* 整えた表：豆 */
  const beans = [];
  for (const K of [...keyState.values()].sort((a, b) => (a.key < b.key ? -1 : 1))) {
    K.versions.forEach((V, i) => {
      const n = V.best?.n || {};
      const latest = i === K.versions.length - 1;
      beans.push({
        key: K.key, version: V.index, shop: K.shop, name: latest ? K.name : V.best?.name, url: K.url,
        first_seen: V.firstSeen, last_seen: V.lastSeen,
        last_in_stock: latest ? K.lastInStock : null, out_of_stock_since: latest && !K.inStock && !K.goneSince ? K.oosSince : null,
        gone_since: latest ? K.goneSince : null,
        status: !latest ? '別ロットへ' : K.goneSince ? '終売' : K.inStock ? '在庫あり' : '在庫切れ',
        new_arrival: !!V.newArrival,
        country: n.country, area: n.area, region: n.region, maker: n.maker, maker_kind: n.makerKind, producer: n.producer, station: n.station,
        varieties: n.varieties, process_groups: n.processGroups, process_category: n.processCategory, process_note: n.processNote,
        altitude: n.altitude, altitude_min: n.altMin, altitude_max: n.altMax, altitude_mid: n.altMid,
        roast: n.roast, roast_stage: n.roastStage, harvest_year: n.harvestYear, single: n.single, decaf: n.decaf, notes: n.notes, flavor_groups: n.flavorGroups,
        published_days: V.publishedDays, observed_days: V.observedDays, read_max: V.best?.read ?? null, how: V.best?.how ?? null,
        source: K.sources.size > 1 ? 'both' : [...K.sources][0],
      });
    });
  }
  tables['clean/beans'] = beans;

  /* 整えた表：価格の履歴 */
  const history = [];
  for (const VS of [...varState.values()].sort((a, b) => (a.vid < b.vid ? -1 : 1))) {
    const all = [...VS.intervals, ...(VS.cur ? [VS.cur] : [])];
    const lastOk = shopState.get(VS.shop)?.lastOk;
    all.forEach((it, i) => history.push({
      key: VS.key, shop: VS.shop, variant_id: VS.variantId, variant: VS.title, grams: VS.grams, band: bandOf(VS.grams), grind: VS.grind,
      price: it.price, compare_at: it.compareAt, price_per_100g: per100(it.price, VS.grams), available: it.available,
      start: it.start, end: it.end, days: it.days, ongoing: i === all.length - 1 && it.end === lastOk, source: VS.source,
    }));
  }
  tables['clean/price_history'] = history;

  /* 市場：価格の分布（月×区分） */
  const segOf = (a, band) => ({
    band, single: a.single === false ? 'ブレンド' : 'シングルオリジン',
    country: a.country || UNKNOWN, process: a.processCategory || UNKNOWN, roast: a.roast || UNKNOWN,
  });
  const groupStats = (reps, dims, { skipUnknown = false } = {}) => {
    const groups = new Map();
    for (const rep of reps) {
      const seg = segOf(attrsOf(rep.key, rep.v), rep.band);
      if (skipUnknown && dims.some((d) => seg[d] === UNKNOWN)) continue;
      const gk = dims.map((d) => seg[d]).join('\u0000');
      if (!groups.has(gk)) groups.set(gk, { seg, vals: [], shops: new Set(), keys: new Set() });
      const g = groups.get(gk);
      g.vals.push(rep.value);
      g.shops.add(rep.shop);
      g.keys.add(rep.key);
    }
    const out = [];
    for (const g of groups.values()) {
      if (g.shops.size < MIN_SHOPS) continue;
      const seg = Object.fromEntries(['band', 'single', 'country', 'process', 'roast'].map((d) => [d, dims.includes(d) ? g.seg[d] : ALL]));
      const s = summarize(g.vals);
      out.push({ ...seg, shops: g.shops.size, beans: g.keys.size, median: s.median, q1: s.q1, q3: s.q3, min: s.min, max: s.max, _vals: g.vals });
    }
    return out;
  };
  const DIST_SETS = [
    ['容量帯×シングル/ブレンド', ['band', 'single']],
    ['容量帯×シングル/ブレンド×国', ['band', 'single', 'country']],
    ['容量帯×シングル/ブレンド×精製', ['band', 'single', 'process']],
    ['容量帯×シングル/ブレンド×焙煎度', ['band', 'single', 'roast']],
    ['容量帯×シングル/ブレンド×国×精製', ['band', 'single', 'country', 'process']],
  ];
  const repsByMonth = new Map();
  for (const mr of monthRep.values()) {
    if (!repsByMonth.has(mr.month)) repsByMonth.set(mr.month, []);
    repsByMonth.get(mr.month).push({ ...mr, value: median(mr.vals) });
  }
  const dist = [];
  for (const m of [...repsByMonth.keys()].sort()) {
    for (const [name, dims] of DIST_SETS) {
      for (const row of groupStats(repsByMonth.get(m), dims)) { delete row._vals; dist.push({ month: m, grouping: name, ...row }); }
    }
  }
  tables['market/price_dist_monthly'] = sortRows(dist, ['month', 'grouping', 'band', 'single', 'country', 'process', 'roast']);

  /* 市場：値上げ・値下げ（同じ商品・同じ容量） */
  const changes = [];
  const CHANGE_SETS = [['全体', null], ['国', 'country'], ['精製の区分', 'process']];
  for (const m of [...months.keys()].sort()) {
    const M = months.get(m);
    const evs = events.filter((e) => e.month === m);
    for (const [name, dim] of CHANGE_SETS) {
      const groups = new Map();
      const valueOf = (key, v) => (dim ? segOf(attrsOf(key, v), null)[dim] : '全体');
      for (const [vid, shop] of M.comparable) {
        const VS = varState.get(vid);
        const val = valueOf(VS.key, keyState.get(VS.key)?.versions.length);
        if (!groups.has(val)) groups.set(val, { comparable: new Set(), shops: new Set(), evs: [] });
        groups.get(val).comparable.add(vid);
        groups.get(val).shops.add(shop);
      }
      for (const e of evs) {
        const val = valueOf(e.key, e.v);
        if (groups.has(val)) groups.get(val).evs.push(e);
      }
      for (const [val, g] of groups) {
        if (g.shops.size < MIN_SHOPS) continue;
        const ups = g.evs.filter((e) => e.kind === 'up');
        const downs = g.evs.filter((e) => e.kind === 'down');
        const med = (es) => (es.length ? round1(median(es.map((e) => e.pct))) : null);
        changes.push({
          month: m, grouping: name, value: val, comparable: g.comparable.size, shops: g.shops.size,
          ups: ups.length, downs: downs.length, sale_starts: g.evs.filter((e) => e.kind === 'sale_start').length, sale_ends: g.evs.filter((e) => e.kind === 'sale_end').length,
          median_change_pct: med([...ups, ...downs]), median_up_pct: med(ups), median_down_pct: med(downs),
        });
      }
    }
  }
  tables['market/price_changes_monthly'] = sortRows(changes, ['month', 'grouping', 'value']);

  /* 市場：品ぞろえの動きと構成 */
  const flow = [];
  const mix = [];
  const MIX_DIMS = [['国', (a) => a.country || UNKNOWN], ['地域区分', (a) => a.area || UNKNOWN], ['精製の区分', (a) => a.processCategory || UNKNOWN],
    ['焙煎度', (a) => a.roast || UNKNOWN], ['シングル/ブレンド', (a) => (a.single === false ? 'ブレンド' : 'シングルオリジン')]];
  for (const m of [...months.keys()].sort()) {
    const M = months.get(m);
    if (M.shops.size < MIN_SHOPS) continue;
    flow.push({ month: m, shops_observed: M.shops.size, beans_active: M.active.size, new_arrivals: M.new, restocks: M.restock, out_of_stock: M.oos, discontinued: M.gone });
    const activeList = [...M.active].map(([key, shop]) => ({ key, shop, a: attrsOf(key, keyState.get(key).versions.length) }));
    for (const [dimName, fn] of MIX_DIMS) {
      const groups = new Map();
      for (const x of activeList) {
        const val = fn(x.a);
        if (!groups.has(val)) groups.set(val, { beans: 0, shops: new Set() });
        groups.get(val).beans++;
        groups.get(val).shops.add(x.shop);
      }
      const other = { beans: 0, shops: new Set() };
      const rows = [];
      for (const [val, g] of groups) {
        if (g.shops.size < MIN_SHOPS) { other.beans += g.beans; g.shops.forEach((s) => other.shops.add(s)); continue; }
        rows.push({ month: m, dimension: dimName, value: val, beans: g.beans, shops: g.shops.size, share_pct: round1((g.beans / activeList.length) * 100) });
      }
      if (other.beans) rows.push({ month: m, dimension: dimName, value: 'その他', beans: other.beans, shops: other.shops.size, share_pct: round1((other.beans / activeList.length) * 100) });
      mix.push(...rows.sort((a, b) => b.beans - a.beans || (a.value < b.value ? -1 : 1)));
    }
  }
  tables['market/assortment_monthly'] = flow;
  tables['market/assortment_mix_monthly'] = mix;

  /* 棚にあった日数 */
  const spellRows = spells.map((sp) => {
    const a = attrsOf(sp.key, sp.version);
    return {
      key: sp.key, version: sp.version, shop: sp.shop, name: keyState.get(sp.key)?.name || null, country: a.country || null, process_category: a.processCategory || null, area: a.area || null,
      start: sp.start, end: sp.end, days: sp.days, stockouts: sp.stockouts || 0, left_censored: !!sp.leftCensored, right_censored: !!sp.rightCensored, end_reason: sp.endReason,
      approx: !!sp.approx,
    };
  }).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.start < b.start ? -1 : 1));
  tables['shops/shelf_days'] = spellRows;
  const shelf = [];
  for (const [name, field] of [['全体', null], ['国', 'country'], ['精製の区分', 'process_category'], ['地域区分', 'area']]) {
    const groups = new Map();
    for (const sp of spellRows) {
      if (sp.end_reason === 'lot' || sp.approx) continue; // ロットの入れかわりと、バックフィルからの推定は入れない
      const val = field ? sp[field] || UNKNOWN : '全体';
      if (!groups.has(val)) groups.set(val, { done: [], shops: new Set(), censored: 0 });
      const g = groups.get(val);
      if (sp.left_censored || sp.right_censored) { g.censored++; continue; }
      g.done.push(sp.days);
      g.shops.add(sp.shop);
    }
    for (const [val, g] of groups) {
      if (g.shops.size < MIN_SHOPS) continue;
      const s = summarize(g.done);
      shelf.push({ grouping: name, value: val, spells: g.done.length, shops: g.shops.size, median_days: s.median, q1_days: s.q1, q3_days: s.q3, censored: g.censored });
    }
  }
  tables['market/shelf_days_summary'] = sortRows(shelf, ['grouping', 'value']);

  /* 値付けシート用の相場（直近90日） */
  const wreps = [...windowRep.values()].map((w) => ({ ...w, value: median(w.vals) }));
  const SHEET_LEVELS = [
    ['国×精製×焙煎度', ['band', 'single', 'country', 'process', 'roast']],
    ['国×精製', ['band', 'single', 'country', 'process']],
    ['国', ['band', 'single', 'country']],
    ['精製', ['band', 'single', 'process']],
    ['焙煎度', ['band', 'single', 'roast']],
    ['容量帯のみ', ['band', 'single']],
  ];
  const sheet = [];
  const segmentValues = new Map(); // db:compare で、手持ちの価格が区分の中のどのあたりかを出すのに使う
  for (const [level, dims] of SHEET_LEVELS) {
    for (const row of groupStats(wreps, dims, { skipUnknown: true })) {
      segmentValues.set(segmentKey(level, row), row._vals);
      delete row._vals;
      sheet.push({ level, ...row, from: windowFrom, to: lastDay });
    }
  }
  tables['market/pricing_sheet'] = sheet;

  /* 店別：価格の位置（直近90日） */
  const pos = [];
  const POS_DIMS = [['全体', null], ['国', 'country'], ['精製の区分', 'process'], ['焙煎度', 'roast']];
  for (const [dimName, dim] of [...POS_DIMS, ['ブレンド', 'blend']]) {
    const groups = new Map();
    for (const w of wreps) {
      const seg = segOf(attrsOf(w.key, w.v), w.band);
      if (dim === 'blend' ? seg.single !== 'ブレンド' : seg.single !== 'シングルオリジン') continue;
      const val = dim === 'blend' ? 'ブレンド' : dim ? seg[dim] : '全体';
      if (val === UNKNOWN) continue;
      const gk = `${w.band}\u0000${val}`;
      if (!groups.has(gk)) groups.set(gk, { band: w.band, value: val, byShop: new Map() });
      const g = groups.get(gk);
      if (!g.byShop.has(w.shop)) g.byShop.set(w.shop, []);
      g.byShop.get(w.shop).push(w.value);
    }
    for (const g of groups.values()) {
      const medians = [...g.byShop].map(([shop, vals]) => ({ shop, med: median(vals), n: vals.length })).sort((a, b) => a.med - b.med);
      medians.forEach((x, i) => {
        const others = [...g.byShop].filter(([s]) => s !== x.shop).flatMap(([, vals]) => vals);
        const om = others.length ? median(others) : null;
        pos.push({
          shop: x.shop, band: g.band, dimension: dimName, value: g.value, shop_beans: x.n, shop_median: Math.round(x.med),
          others_median: om == null ? null : Math.round(om), others_shops: g.byShop.size - 1, others_beans: others.length,
          diff_pct: om ? round1(((x.med - om) / om) * 100) : null, rank: i + 1, shops_in_segment: g.byShop.size, from: windowFrom, to: lastDay,
        });
      });
    }
  }
  tables['shops/shop_price_position'] = sortRows(pos, ['shop', 'band', 'dimension', 'value']);

  /* 店別：品ぞろえの偏り（直近90日に在庫があった豆）。
     値が読めた豆の中で比べる（焙煎度を書かない店などで、「不明」が多いだけの差を偏りと取り違えないように）。読めなかった割合は「不明」の行に出す */
  const amix = [];
  const activeW = [...windowActive].map(([key, x]) => ({ key, shop: x.shop, a: attrsOf(key, x.v) }));
  const shopsW = [...new Set(activeW.map((x) => x.shop))];
  for (const [dimName, fn] of MIX_DIMS) {
    const known = activeW.filter((x) => fn(x.a) !== UNKNOWN);
    const market = new Map();
    for (const x of known) market.set(fn(x.a), (market.get(fn(x.a)) || 0) + 1);
    for (const shop of shopsW) {
      const all = activeW.filter((x) => x.shop === shop);
      const mine = known.filter((x) => x.shop === shop);
      const unknown = all.length - mine.length;
      if (unknown) {
        amix.push({
          shop, dimension: dimName, value: UNKNOWN, shop_beans: unknown, shop_share_pct: round1((unknown / all.length) * 100),
          market_share_pct: round1(((activeW.length - known.length) / activeW.length) * 100), diff_pt: null, from: windowFrom, to: lastDay,
        });
      }
      if (!mine.length) continue; // この見方では、値が読めた豆が1つもない
      const counts = new Map();
      for (const x of mine) counts.set(fn(x.a), (counts.get(fn(x.a)) || 0) + 1);
      for (const [val, total] of market) {
        const c = counts.get(val) || 0;
        const sp = (c / mine.length) * 100;
        const mp = (total / known.length) * 100;
        if (!c && mp < 5) continue; // 店に無く、市場でも少ない値は省く
        amix.push({ shop, dimension: dimName, value: val, shop_beans: c, shop_share_pct: round1(sp), market_share_pct: round1(mp), diff_pt: round1(sp - mp), from: windowFrom, to: lastDay });
      }
    }
  }
  tables['shops/shop_assortment_mix'] = sortRows(amix, ['shop', 'dimension', 'value']);
  tables['shops/data_quality_daily'] = quality;

  const result = { days, lastDay, windowFrom, tables, segmentValues, counts: { days: days.length, shops: shopState.size, beans: keyState.size, variants: varState.size } };
  if (write) {
    await writeAll(dir, result);
    await writeIfChanged(manifestFile, JSON.stringify({ normalize: NORMALIZE_VERSION, lastDay, sources }, null, 2) + '\n');
  }
  return result;
}

// 1日分の観測を exports/観測/YYYY-MM/YYYY-MM-DD.csv に書く（元の観測ログと辞書の版が前回と同じなら書かない）
async function writeObservations(dir, day, rows, manifest, sources) {
  const h = createHash('sha256');
  for (const kind of ['shops', 'items']) {
    try { h.update(await readFile(fileOf(dir, kind, day))); } catch { /* 無い日 */ }
  }
  const sig = `${NORMALIZE_VERSION}:${h.digest('hex').slice(0, 24)}`;
  sources[day] = sig;
  const file = path.join(dir, 'exports', '観測', day.slice(0, 7), `${day}.csv`);
  if (manifest.sources?.[day] === sig) {
    try { await readFile(file); return; } catch { /* 消えていれば作る */ }
  }
  await writeIfChanged(file, toCSV(rows, OBS_COLS, { excel: true }));
}

// 値付けシートの区分を1つの文字列にする（db:compare で使う）
export const segmentKey = (level, seg) => [level, seg.band, seg.single, seg.country, seg.process, seg.roast].join('\u0000');

function isLotChange(prev, n, ext) {
  const p = prev.n;
  for (const f of ['country', 'harvestYear']) if (!empty(p[f]) && !empty(n[f]) && !sameVal(p[f], n[f])) return true;
  // 品種・農園・精製の違いは、同じ版の読み取りどうしのときだけ（ルールを直しただけの変化を、ロットの入れかわりと取り違えない）
  if (prev.ext && ext && prev.ext === ext) {
    for (const f of ['maker', 'varieties', 'processCategory']) if (!empty(p[f]) && !empty(n[f]) && !sameVal(p[f], n[f])) return true;
  }
  return false;
}

function sortRows(rows, keys) {
  return rows.sort((a, b) => {
    for (const k of keys) {
      const x = a[k] ?? '';
      const y = b[k] ?? '';
      if (x < y) return -1;
      if (x > y) return 1;
    }
    return 0;
  });
}

async function writeAll(dir, result) {
  const { tables } = result;
  const describe = [];
  for (const t of TABLES) {
    const rows = tables[t.id] || [];
    await writeIfChanged(path.join(dir, 'tables', `${t.id}.csv`), toCSV(rows, t.cols));
    await writeIfChanged(path.join(dir, 'exports', `${t.ja}.csv`), toCSV(rows, t.cols, { excel: true }));
    describe.push({ table: t.ja, ja: '（この表について）', key: '', desc: t.about });
    for (const c of t.cols) describe.push({ table: t.ja, ja: c.ja, key: c.key, desc: c.desc });
  }
  describe.push({ table: '観測/日付.csv', ja: '（この表について）', key: '', desc: '日ごとの観測。バリエーションごとに1行。Power Query の「フォルダーから」で exports/観測 をまとめて読める' });
  for (const c of OBS_COLS) describe.push({ table: '観測/日付.csv', ja: c.ja, key: c.key, desc: c.desc });
  const DCOLS = [C('table', '表', ''), C('ja', '列（日本語）', ''), C('key', '列（tables/ の英語名）', ''), C('desc', '説明', '')];
  await writeIfChanged(path.join(dir, 'exports', '列の説明.csv'), toCSV(describe, DCOLS, { excel: true }));
  await writeIfChanged(path.join(dir, 'README.md'), readme(result));
  // git に改行を変換させない（Excel 用の CSV は CRLF、ほかは LF のまま保存する。Windows の git の設定に左右されないように）
  await writeIfChanged(path.join(dir, '.gitattributes'), '* -text\n');
}

function readme({ lastDay, counts }) {
  return `# 珈琲しるべ：豆の販売情報DB（非公開）

このリポジトリは、公開リポジトリ「coffee-shirube」の毎日の収集が書きこむ、分析用のデータです。**公開しないでください。**
使い方・列の説明・注意は、公開リポジトリの docs/database.md にあります。

| 場所 | 中身 | 書きかえ |
|---|---|---|
| runs/ | 実行の記録（日ごと） | 追記だけ |
| shops/ | 店ごとの取得結果と、その日の規約の状態（日ごと・gzip の JSON Lines） | 過去の日は書きかえない |
| items/ | 豆ごとの観測（日ごと・gzip の JSON Lines） | 過去の日は書きかえない |
| tables/clean/ | 整えた表（店・豆・価格の履歴） | 毎回作りなおす |
| tables/market/ | 店が特定されない集計（3店以上いる区分だけ） | 毎回作りなおす |
| tables/shops/ | 店ごとの表 | 毎回作りなおす |
| exports/ | Excel 用（日本語の見出し・BOM 付き）。exports/観測 は日ごとの観測 | 毎回作りなおす |

- 記録した日数: ${counts.days}日（最後の記録日: ${lastDay || '—'}）
- 店: ${counts.shops}店 / 豆: ${counts.beans}件 / バリエーション: ${counts.variants}件
- 店が分かるデータ（tables/clean・tables/shops・exports/整えた表・exports/店別・exports/観測）は、外に出さないでください。
`;
}
