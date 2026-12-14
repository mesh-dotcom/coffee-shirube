/*
  豆の販売情報DB：表記をそろえる辞書と、分析の区分
  表（db:build）を作るたびに、観測ログの値にここを当てる。辞書や区分を直して db:build をやりなおせば、過去の分にも効く。
  （説明文から項目を拾う「読み取り」そのものは、説明文を残していないので、過去の分をやりなおせない）
*/
import { extractByRules, FLAVOR_GROUPS } from '../rules.mjs';

export const NORMALIZE_VERSION = 'n1'; // 辞書や区分を変えたら上げる（Excel 用の観測ファイルが作りなおされる）

/* ---------- 容量帯（100g あたりの価格は、同じ容量帯の中だけで比べる） ---------- */
export const BANDS = [[150, '〜150g'], [300, '151〜300g'], [600, '301〜600g'], [Infinity, '601g〜']];
export const bandOf = (g) => (Number.isFinite(g) && g > 0 ? BANDS.find(([max]) => g <= max)[1] : null);
export const per100 = (price, grams) => (price > 0 && grams > 0 ? Math.round((price * 100) / grams) : null);

/* ---------- 表記ゆれ（項目ごと）。左を右にそろえる ---------- */
export const ALIASES = {
  country: { コンゴ: 'コンゴ民主共和国', ケニヤ: 'ケニア', グァテマラ: 'グアテマラ', ホンデュラス: 'ホンジュラス', 'アメリカ(ハワイ)': 'アメリカ（ハワイ）', ハワイ: 'アメリカ（ハワイ）' },
  variety: { ゲシャ: 'ゲイシャ', カツアイ: 'カトゥアイ', カツーラ: 'カトゥーラ', ヘアルーム: 'エチオピア原種', エアルーム: 'エチオピア原種' },
  region: {},
  maker: {},
};
const nfkc = (s) => String(s ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
export function canon(field, v) {
  if (v == null || v === '') return null;
  const t = nfkc(v);
  return ALIASES[field]?.[t] || t || null;
}

/* ---------- 生産国 → 地域区分 ---------- */
const AREAS = {
  アフリカ: ['エチオピア', 'ケニア', 'ルワンダ', 'ブルンジ', 'タンザニア', 'ウガンダ', 'コンゴ民主共和国', 'マラウイ', 'ザンビア'],
  '中東': ['イエメン'],
  '中米・カリブ': ['パナマ', 'コスタリカ', 'エルサルバドル', 'グアテマラ', 'ホンジュラス', 'ニカラグア', 'メキシコ', 'ジャマイカ', 'ドミニカ共和国', 'ハイチ', 'キューバ'],
  南米: ['コロンビア', 'エクアドル', 'ペルー', 'ボリビア', 'ブラジル'],
  'アジア・太平洋': ['中国', '台湾', 'インドネシア', '東ティモール', 'パプアニューギニア', 'ベトナム', 'タイ', 'ラオス', 'ミャンマー', 'フィリピン', 'インド', 'ネパール', 'アメリカ（ハワイ）'],
};
const AREA_OF = new Map(Object.entries(AREAS).flatMap(([a, cs]) => cs.map((c) => [c, a])));
export const areaOf = (country) => (country ? AREA_OF.get(country) || 'その他' : null);

/* ---------- 精製の区分 ---------- */
export function processCategory(groups = []) {
  const g = new Set(groups || []);
  if (!g.size) return null;
  if (g.has('アナエロビック') || g.has('特殊発酵')) return '特殊発酵・嫌気性';
  if (g.size > 1) return '複数';
  return [...g][0];
}

/* ---------- 焙煎度の段階（1 浅 〜 5 深） ---------- */
export const ROAST_STAGES = ['浅煎り', '中浅煎り', '中煎り', '中深煎り', '深煎り'];
export const roastStage = (r) => (ROAST_STAGES.includes(r) ? ROAST_STAGES.indexOf(r) + 1 : null);

/* ---------- 標高の数値（「1,900–2,100m」→ 1900 / 2100 / 2000） ---------- */
export function altitudeNums(text) {
  if (!text) return { min: null, max: null, mid: null };
  const ns = [...nfkc(text).matchAll(/(\d{1,2},\d{3}|\d{3,4})/g)].map((m) => parseInt(m[1].replace(/,/g, ''), 10)).filter((n) => n >= 300 && n <= 3500);
  if (!ns.length) return { min: null, max: null, mid: null };
  const min = Math.min(...ns);
  const max = Math.max(...ns);
  return { min, max, mid: Math.round((min + max) / 2) };
}

/* ---------- 収穫年（商品名に「2025」「2026」のように書かれているときだけ） ---------- */
export function harvestYear(name, { now = new Date() } = {}) {
  const m = /(?<![\d])(20[12]\d)(?![\d])/.exec(nfkc(name));
  if (!m) return null;
  const y = parseInt(m[1], 10);
  return y >= 2015 && y <= now.getUTCFullYear() + 1 ? y : null;
}

/* ---------- デカフェ ---------- */
const DECAF = /(デカフェ|カフェインレス|ノンカフェイン|カフェインフリー|decaf|caffeine[- ]?free)/i;
export const isDecaf = (name) => DECAF.test(nfkc(name));

/* ---------- 風味の分類（サイトの風味タイプと同じ） ---------- */
export const flavorGroups = (notes = []) => [...new Set((notes || []).map((n) => FLAVOR_GROUPS.get(n)).filter(Boolean))];

/* ---------- 1行の観測を、分析に使う形にそろえる ---------- */
export function normalizeRow(r) {
  const country = canon('country', r.country);
  const varieties = [...new Set((r.varieties || []).map((v) => canon('variety', v)).filter(Boolean))];
  const alt = altitudeNums(r.altitude);
  return {
    country,
    area: areaOf(country),
    region: canon('region', r.region),
    maker: canon('maker', r.maker),
    makerKind: r.makerKind || null,
    producer: r.producer || null,
    station: r.station || null,
    varieties,
    processGroups: r.processGroups || [],
    processCategory: processCategory(r.processGroups),
    processNote: r.processNote || null,
    altitude: r.altitude || null,
    altMin: alt.min, altMax: alt.max, altMid: alt.mid,
    roast: r.roast || null,
    roastStage: roastStage(r.roast),
    harvestYear: harvestYear(r.name),
    decaf: !!r.decaf || isDecaf(r.name),
    single: r.single !== false,
    notes: r.notes || [],
    flavorGroups: flavorGroups(r.notes),
  };
}

/* ---------- 手持ちの価格表（db:compare）の入力をそろえる ---------- */
const one = (s) => extractByRules({ name: nfkc(s), productType: '', tags: '', text: '', variants: null });
export function inputCountry(s) {
  if (!s) return null;
  return canon('country', one(s).country || s);
}
export function inputProcess(s) {
  if (!s) return null;
  return processCategory(one(s).process_groups) || null;
}
// 「中浅」「中深」を先に見る（「浅」「深」だけで決めない）。呼び名の対応は scripts/rules.mjs の焙煎度と同じ
const ROAST_WORDS = [
  [/中浅|ミディアム|medium[- ]?light|light[- ]?medium/i, '中浅煎り'],
  [/中深|シティ|city|medium[- ]?dark/i, '中深煎り'],
  [/浅|ライト|シナモン|light|cinnamon/i, '浅煎り'],
  [/深|フレンチ|イタリアン|dark|french|italian/i, '深煎り'],
  [/中|ハイ|high|medium/i, '中煎り'],
];
export function inputRoast(s) {
  if (!s) return null;
  const t = nfkc(s);
  if (ROAST_STAGES.includes(t)) return t;
  for (const [re, r] of ROAST_WORDS) if (re.test(t)) return r;
  return null;
}
