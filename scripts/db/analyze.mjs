/*
  豆の販売情報DB：コンサル・値付けのための出力（db:report と db:compare）
  結果は、どのリポジトリにも入らない作業フォルダに書く。中身（価格など）は画面に出さず、件数とファイルの場所だけを出す
*/
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { today } from '../lib.mjs';
import { build, segmentKey, TABLES, WINDOW_DAYS, MIN_SHOPS, RESTOCK_GAP } from './build.mjs';
import { toCSV, parseCSV, decodeText } from './csv.mjs';
import { bandOf, per100, inputCountry, inputProcess, inputRoast } from './normalize.mjs';

const C = (key, ja, desc = '') => ({ key, ja, desc });
const UNKNOWN = '不明';
const NO_AREA = '所在地の記録なし';
// 店の所在地を、最初の都道府県・市でまとめる（例:「東京（神保町・銀座ほか）、名古屋、大阪」→「東京」）
const areaGroup = (a) => (a ? a.split(/[（(、,・/]/)[0].trim() || a : NO_AREA);
const tableCols = (id) => TABLES.find((t) => t.id === id).cols;
const yen = (n) => (n == null ? '—' : `¥${Math.round(n).toLocaleString('ja-JP')}`);
const pct = (n) => (n == null ? '—' : `${n > 0 ? '+' : ''}${n}%`);
const md = (s) => String(s ?? '—').replace(/\|/g, '｜').replace(/\r?\n/g, ' ');

/* ---------- 店別の比較レポート ---------- */
export async function report(dir, shopId, outDir) {
  const res = await build(dir, { write: false });
  const T = res.tables;
  const shop = T['clean/shops'].find((s) => s.shop === shopId);
  if (!shop) throw new Error(`「${shopId}」の記録はありません（店ID は shops.json の id）`);
  const beans = T['clean/beans'].filter((b) => b.shop === shopId && b.status !== '別ロットへ');
  const pos = T['shops/shop_price_position'].filter((p) => p.shop === shopId);
  const mix = T['shops/shop_assortment_mix'].filter((p) => p.shop === shopId);
  const spells = T['shops/shelf_days'].filter((s) => s.end_reason !== 'lot' && !s.approx);
  const done = (rows) => rows.filter((s) => !s.left_censored && !s.right_censored).map((s) => s.days).sort((a, b) => a - b);
  const mid = (a) => (a.length ? a[Math.floor((a.length - 1) / 2)] : null);
  const shelfText = (a) => (a.length ? `中央値 ${mid(a)}日（見届けた ${a.length}件）` : 'まだ見届けた豆がありません');
  const mineDone = done(spells.filter((s) => s.shop === shopId));
  const othersDone = done(spells.filter((s) => s.shop !== shopId));
  const count = (st) => beans.filter((b) => b.status === st).length;
  const recorded = T['clean/shops'].filter((s) => s.days_ok > 0);
  const areas = new Map();
  for (const s of recorded) { const a = areaGroup(s.area); areas.set(a, (areas.get(a) || 0) + 1); }
  const areaText = [...areas].sort((a, b) => (a[0] === NO_AREA) - (b[0] === NO_AREA) || b[1] - a[1]).map(([a, n]) => `${a} ${n}店`).join('・');
  const compared = mix.filter((m) => m.value !== UNKNOWN && m.diff_pt != null);
  const unread = mix.filter((m) => m.value === UNKNOWN && m.shop_share_pct >= 50);
  const day = today();
  const lines = [
    `# 店別の比較レポート：${md(shop.name)}`,
    '',
    `- 作成日：${day}（観測ログの最後の日：${res.lastDay}）`,
    `- 価格と品ぞろえの比較の期間：${res.windowFrom} 〜 ${res.lastDay}（直近${WINDOW_DAYS}日）`,
    `- この店の記録：${shop.first_ok || '—'} 〜 ${shop.last_ok || '—'}（取得できた日 ${shop.days_ok}日・できなかった日 ${shop.days_error}日）`,
    `- 比べた市場：DB に記録している ${recorded.length}店（${areaText}）`,
    '',
    '## 品ぞろえ',
    '',
    `- いま在庫あり ${count('在庫あり')}件 ／ 在庫切れ ${count('在庫切れ')}件 ／ 一覧から消えた ${count('終売')}件 ／ 記録を始めてからの新入荷 ${beans.filter((b) => b.new_arrival).length}件`,
    '',
    '市場との差が大きい順（直近の在庫があった豆の構成比。値が読めた豆の中で比べています）',
    '',
    '| 見方 | 値 | この店 | 市場 | 差 |',
    '|---|---|---|---|---|',
    ...[...compared].sort((a, b) => Math.abs(b.diff_pt) - Math.abs(a.diff_pt)).slice(0, 10)
      .map((m) => `| ${md(m.dimension)} | ${md(m.value)} | ${m.shop_share_pct}%（${m.shop_beans}件） | ${m.market_share_pct}% | ${m.diff_pt > 0 ? '+' : ''}${m.diff_pt}pt |`),
    ...(unread.length ? ['', `- 値が読めなかった豆が多い見方（この店）：${unread.map((m) => `${md(m.dimension)} ${m.shop_share_pct}%`).join('・')}。お店が書いていないか、読み取れていない項目です。この見方の差は参考にとどめてください。`] : []),
    '',
    '## 価格の位置（100g あたり・税込）',
    '',
    '同じ容量帯の中だけで比べています。「ほかの店」は、この店を除いた市場の中央値です。順位は安い順です。',
    '',
    '| 容量帯 | 見方 | 値 | この店（豆数） | ほかの店（店数） | 差 | 順位 |',
    '|---|---|---|---|---|---|---|',
    ...pos.filter((p) => p.others_shops >= 1).map((p) => `| ${md(p.band)} | ${md(p.dimension)} | ${md(p.value)} | ${yen(p.shop_median)}（${p.shop_beans}） | ${yen(p.others_median)}（${p.others_shops}店） | ${pct(p.diff_pct)} | ${p.rank}/${p.shops_in_segment} |`),
    '',
    '## 棚にあった日数（入荷から在庫切れ・終売まで）',
    '',
    `${RESTOCK_GAP}日より短い在庫切れのあと同じロットのまま戻ったときは、区切らずに続けて数えています。`,
    '',
    `- この店：${shelfText(mineDone)}`,
    `- ほかの店：${shelfText(othersDone)}`,
    ...(!mineDone.length || !othersDone.length ? ['', `- 「見届けた」のは、記録を始めてから入荷して、在庫切れのまま${RESTOCK_GAP}日たった（または一覧から消えた）豆です。記録が短いうちは件数が少なく、日を追うごとに増えます。`] : []),
    '',
    '## 読むときの注意',
    '',
    `- 市場は DB に記録している店だけです。店の数が少なく、地域にも偏りがあります。ほかの店が ${MIN_SHOPS - 1}店以下の区分は、参考にとどめてください。`,
    '- 100g あたりの価格は、容量が大きいほど安くなります。容量帯をまたいで比べないでください。',
    '- 新入荷・在庫切れ・一覧から消えた日は、毎日の観測から判断した目安です（取得できなかった日は数えていません）。',
    '- 2026-11 のはじめの分は、過去のサイトのデータ（載せた豆と最小容量の価格だけ）から作っています。',
    '',
  ];
  await mkdir(outDir, { recursive: true });
  const base = path.join(outDir, `店別レポート_${shopId}_${day}`);
  await writeFile(`${base}.md`, lines.join('\n'), 'utf8');
  await writeFile(`${base}_価格の位置.csv`, toCSV(pos, tableCols('shops/shop_price_position'), { excel: true }), 'utf8');
  await writeFile(`${base}_品ぞろえの偏り.csv`, toCSV(mix, tableCols('shops/shop_assortment_mix'), { excel: true }), 'utf8');
  return { files: [`${base}.md`, `${base}_価格の位置.csv`, `${base}_品ぞろえの偏り.csv`], rows: pos.length + mix.length };
}

/* ---------- 手持ちの価格表を市場と比べる ---------- */
const FIELD = {
  name: ['商品名', 'name'], country: ['国', '生産国', 'country'], process: ['精製', '精製方法', 'process'], roast: ['焙煎度', 'roast'],
  grams: ['容量g', '容量', 'grams'], price: ['税込価格', '価格', 'price'], single: ['シングル/ブレンド', 'single'],
};
const get = (row, f) => { for (const k of FIELD[f]) if (row[k] != null && row[k] !== '') return row[k]; return ''; };
const num = (s) => { const n = parseFloat(String(s).normalize('NFKC').replace(/[¥￥,円g\s]/gi, '')); return Number.isFinite(n) && n > 0 ? n : null; };
const LEVELS = [
  ['国×精製×焙煎度', ['country', 'process', 'roast']], ['国×精製', ['country', 'process']], ['国', ['country']],
  ['精製', ['process']], ['焙煎度', ['roast']], ['容量帯のみ', []],
];
export const COMPARE_COLS = [
  C('name', '商品名'), C('country', '国'), C('process', '精製の区分'), C('roast', '焙煎度'), C('grams', '容量g'), C('price', '税込価格'),
  C('price_per_100g', '100gあたり'), C('band', '容量帯'), C('single', 'シングル/ブレンド'),
  C('level', '比べた区分', '相場がある、いちばん細かい区分'), C('shops', '店数'), C('beans', '豆数'),
  C('median', '中央値（100gあたり）'), C('q1', '第1四分位'), C('q3', '第3四分位'),
  C('diff_pct', '中央値との差（%）'), C('position_pct', '区分の中での位置（%）', '0 がいちばん安い・100 がいちばん高い'), C('note', 'メモ'),
];

export async function compare(dir, file, outDir) {
  const input = parseCSV(decodeText(await readFile(file)));
  const res = await build(dir, { write: false });
  const sheet = res.tables['market/pricing_sheet'];
  const out = [];
  let matched = 0;
  for (const row of input) {
    const name = get(row, 'name');
    const grams = num(get(row, 'grams'));
    const price = num(get(row, 'price'));
    const p100 = per100(price, grams);
    const band = bandOf(grams);
    const singleIn = get(row, 'single');
    const single = /ブレンド|blend/i.test(singleIn || name) ? 'ブレンド' : 'シングルオリジン';
    const seg = { country: inputCountry(get(row, 'country')), process: inputProcess(get(row, 'process')), roast: inputRoast(get(row, 'roast')) };
    const r = { name, country: seg.country, process: seg.process, roast: seg.roast, grams, price, price_per_100g: p100, band, single };
    if (!p100) { out.push({ ...r, note: '容量g と税込価格を数字で入れてください' }); continue; }
    let hit = null;
    for (const [level, dims] of LEVELS) {
      if (dims.some((d) => !seg[d])) continue;
      hit = sheet.find((s) => s.level === level && s.band === band && s.single === single && dims.every((d) => s[d] === seg[d]));
      if (hit) break;
    }
    if (!hit) { out.push({ ...r, note: `この容量帯の相場がまだありません（${MIN_SHOPS}店以上の区分だけ出しています）` }); continue; }
    matched++;
    const vals = res.segmentValues.get(segmentKey(hit.level, hit)) || [];
    const position = vals.length ? Math.round((vals.filter((v) => v < p100).length + vals.filter((v) => v === p100).length / 2) / vals.length * 100) : null;
    out.push({
      ...r, level: hit.level, shops: hit.shops, beans: hit.beans, median: hit.median, q1: hit.q1, q3: hit.q3,
      diff_pct: hit.median ? Math.round(((p100 - hit.median) / hit.median) * 1000) / 10 : null, position_pct: position,
      note: `${hit.from}〜${hit.to} の相場`,
    });
  }
  await mkdir(outDir, { recursive: true });
  const target = path.join(outDir, `価格表の比較_${today()}.csv`);
  await writeFile(target, toCSV(out, COMPARE_COLS, { excel: true }), 'utf8');
  return { file: target, rows: out.length, matched };
}
