// 豆の販売情報DB のテスト（ネット接続・APIキー不要）。tests/mock-run.mjs から呼ぶ
//   観測の記録・同じ日の再実行・1店だけの実行・失敗した店・規約による除外・表の作りなおし・100g あたりの価格・
//   「一覧から消えた」の判定・バックフィル・公開側にデータがコミットされないこと・サイトに出す beans.json が変わらないこと
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, mkdirSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import assert from 'node:assert/strict';
import { writeJSONL, readJSONL, fileOf } from '../scripts/db/store.mjs';
import { parseCSV } from '../scripts/db/csv.mjs';
import { writeJSON } from '../scripts/lib.mjs';

const todayJST = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const baseEnv = {
  ...process.env, ANTHROPIC_API_KEY: 'test', REQUEST_GAP_MS: '0', EXTRACTOR: '', GITHUB_ACTIONS: '', GITHUB_STEP_SUMMARY: '', GITHUB_OUTPUT: '',
  DB_OBSERVE: '', DB_DIR: '', MOCK_LOG: '', ONLY_SHOP: '',
};
const node = (args, env = {}) => execFileSync('node', args, { env: { ...baseEnv, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const collect = (dir, env = {}) => node(['--import', './tests/mock-fetch.mjs', 'scripts/collect.mjs'], { DATA_DIR: dir, ...env });
const db = (args, env = {}) => node(['scripts/db.mjs', ...args], env);
const fails = (fn) => { try { fn(); return null; } catch (e) { return `${e.stdout || ''}${e.stderr || ''}`; } };
const readJ = (f) => JSON.parse(readFileSync(f, 'utf8'));
const dirs = [];
const T = (name) => { const d = mkdtempSync(path.join(tmpdir(), `shirube-db-${name}-`)); dirs.push(d); return d; };
const hasGit = (() => { try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
// 商品の説明文（DB にも残してはいけない）
const DESCRIPTION = /果実感をフローラルな印象|全国送料300円|72時間タンク|ジューシーな果実感|今月のおすすめです/;

/* ---------- 毎日の観測：サイトに出す結果を変えず、アクセスも増やさない ---------- */
const OKT = { status: 'ok', commercial: 'ok', manual: true, checkedAt: '2026-12-01', checkedBy: '目視確認' };
const shopsConf = { commercial: false, shops: [
  { id: 'a', name: 'A店', url: 'https://shop-a.test/', area: '東京', terms: OKT },
  { id: 'b', name: 'B店', url: 'https://shop-b.test/', listUrls: ['/collections/beans'], terms: { ...OKT, checkedBy: 'Claude' } },
  { id: 'c', name: 'C店', url: 'https://shop-c.test/', terms: OKT },
  { id: 'cng', name: '商業利用NGの店', url: 'https://www.shop-d.test/', terms: { ...OKT, commercial: 'ng' } },
  { id: 'perm', name: '許諾の店', url: 'https://t-ok.test/', terms: { status: 'permission', commercial: 'ok', manual: true, checkedBy: '目視確認' } },
  { id: 'n', name: '未確認の店', url: 'https://unchecked.test/' },
  { id: 'off', name: '休止中', url: 'https://off.test/', enabled: false, terms: OKT },
] };
const plain = T('plain');
const withDb = T('withdb');
for (const d of [plain, withDb]) writeFileSync(path.join(d, 'shops.json'), JSON.stringify(shopsConf));
const obsFile = path.join(T('obs'), 'observe.json');
collect(plain, { MOCK_LOG: path.join(plain, 'req.log') });
const out1 = collect(withDb, { MOCK_LOG: path.join(withDb, 'req.log'), DB_OBSERVE: obsFile });
const strip = (f) => { const j = readJ(f); delete j.generatedAt; return JSON.stringify(j); };
assert.equal(strip(path.join(withDb, 'beans.json')), strip(path.join(plain, 'beans.json')), 'DB に記録しても、サイトに出す beans.json は同じ');
assert.equal(readFileSync(path.join(withDb, 'cache.json'), 'utf8'), readFileSync(path.join(plain, 'cache.json'), 'utf8'), 'キャッシュも同じ');
assert.equal(readFileSync(path.join(withDb, 'req.log'), 'utf8'), readFileSync(path.join(plain, 'req.log'), 'utf8'), 'お店へのアクセスは増えない（同じリクエスト）');
assert.match(out1, /豆の販売情報DBの観測を書き出しました: 記録 3店・豆 \d+件 \/ 取得できなかった店 1店 \/ 対象外 3店/, 'ログには件数だけを出す');

const obs = readJ(obsFile);
const S0 = (id) => obs.shops.find((s) => s.shop === id);
assert.deepEqual(['a', 'b', 'perm'].map((id) => S0(id).status), ['ok', 'ok', 'ok']);
assert.deepEqual([S0('c').status, S0('c').error.kind], ['error', 'robots'], '取得の失敗は種類を残す');
assert.ok(S0('cng').status === 'excluded' && /商業利用/.test(S0('cng').reason), '情報の商業利用を禁止しているお店は対象外（サイトには載せていても）');
assert.ok(S0('n').status === 'excluded' && /確認がまだ/.test(S0('n').reason), '規約が未確認のお店は対象外');
assert.ok(S0('off').status === 'excluded' && /止めた/.test(S0('off').reason), '止めたお店は対象外');
assert.deepEqual(S0('a').terms, { status: 'ok', commercial: 'ok', permission: false, eyeChecked: true, checkedAt: '2026-12-01', changed: null }, 'その日の規約の状態を残す');
assert.equal(S0('b').terms.eyeChecked, false);
assert.equal(S0('perm').terms.permission, true, '許諾をもらったお店は記録する');
assert.ok(!obs.items.some((r) => ['cng', 'n', 'off', 'c'].includes(r.shop)), '対象外・失敗のお店の豆は残さない');
const it0 = (k) => obs.items.find((r) => r.key === k);
assert.ok(!it0('a:dripper') && !it0('a:tasting') && !it0('a:glass') && !it0('a:hidden-lot'), '器具・飲み比べ・グッズ・noindex の商品は残さない');
const so = it0('a:kenya-so');
assert.ok(so && so.inStock === false && so.published === false && so.how === 'offline' && so.pageChecked === false, '売り切れの豆も、一覧の情報だけで（通信なしで）記録する');
assert.deepEqual(so.variants.map((v) => [v.grams, v.price, v.available]), [[150, 2000, false]]);
const bl = it0('a:blend');
assert.ok(bl && bl.single === false && bl.inStock && !bl.published, 'ブレンドも記録する');
const eth = it0('a:eth-gesha');
assert.ok(eth.published && eth.how === 'site' && eth.read === 8 && eth.productId === 101 && eth.publishedAt === '2026-01-10T10:00:00+09:00');
assert.deepEqual(eth.variants.map((v) => [v.id, v.grams, v.price, v.compareAt, v.available, v.grind]),
  [[1001, 100, 3000, 3500, true, 'whole'], [1002, 100, 3000, null, true, 'ground'], [1003, 200, 5600, null, true, 'whole']], 'バリエーションをすべて（セール前の価格・挽き方も）残す');
const site = readJ(path.join(withDb, 'beans.json'));
assert.deepEqual(obs.items.filter((r) => r.published).map((r) => r.key).sort(), site.beans.filter((b) => ['a', 'b', 'perm'].includes(b.shop)).map((b) => b.id).sort(), 'サイトに載せた豆は、DB でも「載せた」になる');
assert.ok(!DESCRIPTION.test(readFileSync(obsFile, 'utf8')), '説明文は残さない');

/* ---------- 観測ログへの記録 ---------- */
const store = T('store');
const day = obs.run.day;
db(['record', '--from', obsFile, '--db', store]);
let items = await readJSONL(fileOf(store, 'items', day));
assert.equal(items.length, obs.items.length);
assert.ok(existsSync(fileOf(store, 'shops', day)) && existsSync(fileOf(store, 'runs', day)));
assert.ok(!DESCRIPTION.test(gunzipSync(readFileSync(fileOf(store, 'items', day))).toString('utf8')), '観測ログにも説明文は無い');

// 同じ日の再実行：その日の分を置きかえる（同じ豆を二重にしない）。実行の記録は追記
collect(withDb, { DB_OBSERVE: obsFile });
db(['record', '--from', obsFile, '--db', store]);
items = await readJSONL(fileOf(store, 'items', day));
assert.equal(new Set(items.map((r) => r.key)).size, items.length, '同じ日の再実行でも、同じ豆を二重に記録しない');
assert.equal(readJ(fileOf(store, 'runs', day)).length, 2, '実行の記録は追記する');

// 1店だけの実行：その店の分だけ置きかえる
const aBefore = items.filter((r) => r.shop === 'a');
collect(withDb, { DB_OBSERVE: obsFile, ONLY_SHOP: 'b' });
assert.deepEqual(readJ(obsFile).shops.map((s) => s.shop), ['b'], '1店だけの実行では、その店だけを観測する');
db(['record', '--from', obsFile, '--db', store]);
items = await readJSONL(fileOf(store, 'items', day));
assert.deepEqual(items.filter((r) => r.shop === 'a'), aBefore, 'ほかのお店の記録はそのまま');

// 取得に失敗した回：豆の行は書かない。先に成功した記録は消さない
collect(withDb, { DB_OBSERVE: obsFile, ONLY_SHOP: 'a', MOCK_BUSY_JSON: '1' });
const obsF = readJ(obsFile);
assert.deepEqual([obsF.shops[0].status, obsF.shops[0].error.kind, obsF.items.length], ['error', 'busy', 0], '混んでいた店は、失敗の種類だけを残す');
db(['record', '--from', obsFile, '--db', store]);
items = await readJSONL(fileOf(store, 'items', day));
assert.deepEqual(items.filter((r) => r.shop === 'a'), aBefore, '先に成功した記録を、あとの失敗で消さない');
assert.deepEqual(readJ(fileOf(store, 'runs', day)).at(-1).kept, ['a']);
const store2 = T('store2');
db(['record', '--from', obsFile, '--db', store2]);
assert.equal((await readJSONL(fileOf(store2, 'shops', day)))[0].status, 'error');
assert.equal((await readJSONL(fileOf(store2, 'items', day))).length, 0, '初めての日に失敗した店は、豆の行が無い');

// 過去の日の観測ログは書きかえない
const oldObs = path.join(path.dirname(obsFile), 'old.json');
writeFileSync(oldObs, JSON.stringify({ ...obsF, run: { ...obsF.run, day: '2026-01-01' } }));
assert.match(fails(() => db(['record', '--from', oldObs, '--db', store])), /過去の日の観測ログは書きかえません/);

// data/ の中には観測を書かない。書けなくても、サイトの更新は止めない
const inData = path.join(withDb, 'observe.json');
const outW = collect(withDb, { DB_OBSERVE: inData });
assert.ok(!existsSync(inData) && /観測を書き出せませんでした/.test(outW), 'data/ の中には観測を書かない');
assert.ok(readJ(path.join(withDb, 'beans.json')).beans.length > 0, 'サイトの更新は止めない');

/* ---------- 公開リポジトリにデータが入らないこと ---------- */
assert.match(readFileSync('.gitignore', 'utf8'), /^\.db-store\/$/m, 'DB を取りこむ場所は .gitignore に入っている');
assert.match(readFileSync('.github/save-data.sh', 'utf8'), /^git add data\/$/m, 'サイトのデータの保存は data/ だけ');
assert.match(fails(() => db(['build', '--db', 'data/db'])) || '', /data\/ の中には置けません/);
assert.match(fails(() => db(['build'])) || '', /DB の場所を指定してください/);
if (hasGit) {
  assert.match(fails(() => db(['build', '--db', 'tests/db-here'])) || '', /\.gitignore に入っていません/, '公開リポジトリの中で、除外されていない場所は使えない');
  const repo = T('ignore');
  const g = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  g('init', '-q');
  writeFileSync(path.join(repo, '.gitignore'), readFileSync('.gitignore', 'utf8'));
  mkdirSync(path.join(repo, '.db-store', 'items'), { recursive: true });
  writeFileSync(path.join(repo, '.db-store', 'items', '2026-12-01.jsonl.gz'), 'x');
  mkdirSync(path.join(repo, 'data'));
  writeFileSync(path.join(repo, 'data', 'beans.json'), '{}');
  g('add', '-A');
  assert.deepEqual(g('diff', '--cached', '--name-only').trim().split('\n').sort(), ['.gitignore', 'data/beans.json'], 'DB のファイルは公開リポジトリにコミットされない');
}

/* ---------- 表を作りなおす（作った観測ログで、日をまたぐ動きを確かめる） ---------- */
const syn = T('syn');
const D = ['2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05', '2026-10-06'];
const terms = { status: 'ok', commercial: 'ok', permission: false, eyeChecked: true, checkedAt: '2026-09-30', changed: null };
const S = (date, shop, status = 'ok', extra = {}) => ({
  v: 1, date, shop, name: shop.toUpperCase(), url: `https://${shop}.test/`, area: null, platform: 'shopify', status,
  error: status === 'error' ? { kind: 'busy', message: 'HTTP 429' } : null, reason: status === 'excluded' ? '利用規約で情報の商業利用が禁止されている' : null,
  listed: null, recorded: 0, inStock: 0, published: 0, terms, ...extra,
});
const I = (date, shop, handle, { price = 1800, grams = 100, id = 1, available = true, compareAt = null, country = 'エチオピア', pg = ['ウォッシュト'], roast = null, publishedAt = null, how = 'site', extractor = 'rules:r3' } = {}) => ({
  v: 1, date, shop, key: `${shop}:${handle}`, url: `https://${shop}.test/products/${handle}`, productId: null, publishedAt,
  name: `${country} ${handle}`, country, processGroups: pg, roast, single: true, decaf: false, how, extractor, read: 2, pageChecked: true,
  published: available, inStock: available, variants: [{ id, title: `${grams}g`, grams, price, compareAt, available, grind: null }],
});
for (let i = 0; i < D.length; i++) {
  const day = D[i];
  const shops = [S(day, 's1'), i === 3 ? S(day, 's2', 'error') : S(day, 's2'), S(day, 's3'), S(day, 's4', 'ok', i < 2 ? { backfill: true } : {}), S(day, 'x', 'excluded')];
  const its = [];
  if (i <= 2) its.push(I(day, 's1', 'gone', { price: 1500 })); // 3日目まで並び、そのあと一覧から消える
  its.push(I(day, 's1', 'oos', { available: i < 2 })); // 3日目から在庫切れ
  its.push(I(day, 's1', 'up', { grams: 150, price: i < 3 ? 2250 : 2475, id: 31, country: 'コロンビア' })); // 4日目に10%値上げ
  if (i !== 3) { // 4日目は s2 の取得に失敗した日
    if ([0, 1, 5].includes(i)) its.push(I(day, 's2', 'flicker')); // 3日目と5日目に無いが、取得できなかった日をはさむので「消えた」にはしない
    its.push(I(day, 's2', 'sale', { id: 41, price: i < 2 ? 2000 : 1600, compareAt: i < 2 ? null : 2000 })); // 3日目からセール
  }
  its.push(I(day, 's3', 'base'));
  if (i >= 2) {
    its.push(I(day, 's3', 'new', { publishedAt: '2026-10-02T10:00:00+09:00' })); // 記録を始めたあとに公開された → 新入荷
    its.push(I(day, 's3', 'old', { publishedAt: '2026-01-01T00:00:00+09:00' })); // 前から公開されていた → 新入荷ではない
    its.push(I(day, 's4', 'live'));
  }
  if (i === 0) its.push(I(day, 's4', 'bf', { how: 'backfill', extractor: null })); // バックフィルの日にだけある豆
  await writeJSONL(fileOf(syn, 'shops', day), shops);
  await writeJSONL(fileOf(syn, 'items', day), its);
  await writeJSON(fileOf(syn, 'runs', day), [{ v: 1, day }]);
}
db(['build', '--db', syn]);
const table = (f) => parseCSV(readFileSync(path.join(syn, 'tables', f), 'utf8'));
const beansT = table('clean/beans.csv');
const B = (k) => beansT.find((r) => r.key === k);
assert.deepEqual([B('s1:gone').status, B('s1:gone').gone_since], ['終売', D[3]], '取得できた日に3回続けて一覧に無ければ「一覧から消えた」');
assert.deepEqual([B('s2:flicker').status, B('s2:flicker').gone_since], ['在庫あり', ''], '取得できなかった日は数えない');
assert.deepEqual([B('s1:oos').status, B('s1:oos').out_of_stock_since, B('s1:oos').last_in_stock], ['在庫切れ', D[2], D[1]]);
assert.deepEqual([B('s3:new').new_arrival, B('s3:old').new_arrival, B('s3:base').new_arrival, B('s4:live').new_arrival], ['true', 'false', 'false', 'false'], '新入荷は、記録を始めたあとに公開された豆だけ');
assert.deepEqual([B('s4:bf').status, B('s4:bf').gone_since], ['終売', D[2]], 'バックフィルの日は「消えた」の判定に使わない');
const ph = table('clean/price_history.csv').filter((r) => r.key === 's1:up');
assert.deepEqual(ph.map((r) => [r.price, r.start, r.end, r.price_per_100g]), [['2250', D[0], D[2], '1500'], ['2475', D[3], D[5], '1650']], '価格が同じだった期間と、100g あたりの価格');
const ch = table('market/price_changes_monthly.csv').find((r) => r.month === '2026-10' && r.grouping === '全体');
assert.deepEqual([ch.ups, ch.downs, ch.sale_starts, ch.median_up_pct], ['1', '0', '1', '10'], '同じ商品・同じ容量で比べた値上げと、セールの始まり');
const dist = table('market/price_dist_monthly.csv');
const ethRow = dist.find((r) => r.grouping === '容量帯×シングル/ブレンド×国×精製' && r.country === 'エチオピア' && r.process === 'ウォッシュト');
assert.ok(ethRow && ethRow.band === '〜150g' && Number(ethRow.shops) === 4, '3店以上の区分は集計に出す');
assert.ok(!dist.some((r) => r.country === 'コロンビア'), '2店以下の区分は、店が特定されない集計に出さない');
assert.ok(!dist.some((r) => r.band === '151〜300g' && r.country !== '（すべて）'), '容量帯ごとに分ける');
const flow = table('market/assortment_monthly.csv').find((r) => r.month === '2026-10');
assert.deepEqual([flow.new_arrivals, flow.discontinued, flow.out_of_stock], ['1', '2', '2']);
const sheet = table('market/pricing_sheet.csv');
assert.ok(sheet.some((r) => r.level === '国×精製' && r.country === 'エチオピア' && r.from === D[0] && r.to === D[5]), '値付けシート用の相場');
assert.equal(table('shops/shelf_days.csv').find((r) => r.key === 's4:bf').approx, 'true', 'バックフィルから推定した期間には印を付ける');
assert.ok(table('shops/data_quality_daily.csv').some((r) => r.shop === 's2' && r.date === D[3] && r.status === 'error' && r.error_kind === 'busy'));
const excel = readFileSync(path.join(syn, 'exports', '市場', '値付けシート用の相場.csv'), 'utf8');
assert.ok(excel.startsWith('﻿区分の細かさ,') && excel.includes('\r\n'), 'Excel 用は BOM 付き・日本語の見出し・CRLF');
assert.ok(readFileSync(path.join(syn, 'exports', '観測', '2026-10', `${D[0]}.csv`), 'utf8').startsWith('﻿日付,店ID,店名'), '日ごとの観測（Power Query でフォルダごと読める）');
assert.ok(readFileSync(path.join(syn, 'exports', '列の説明.csv'), 'utf8').includes('100gあたり'), '列の説明');
// もう一度作っても、何も変わらない
const snapshot = (d) => {
  const out = {};
  const walk = (p) => { for (const f of readdirSync(p, { withFileTypes: true })) { const q = path.join(p, f.name); if (f.isDirectory()) walk(q); else out[path.relative(d, q)] = readFileSync(q).toString('base64'); } };
  walk(d);
  return out;
};
const before = snapshot(syn);
db(['build', '--db', syn]);
assert.deepEqual(snapshot(syn), before, '同じ観測ログからは、同じ表ができる');
assert.equal(readFileSync(path.join(syn, '.gitattributes'), 'utf8'), '* -text\n', 'DB のリポジトリでは、git に改行を変換させない');

/* ---------- 棚にあった日数（短い在庫切れでは区切らない）・品ぞろえの偏り（「不明」を除いて比べる） ---------- */
{
  const sh = T('shelf');
  const E = Array.from({ length: 12 }, (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`);
  const pub = `${E[1]}T10:00:00+09:00`; // 記録を始めた次の日に公開 → 新入荷（始まりが分かる期間）
  // i 日目の在庫：'+' 在庫あり・'-' 在庫切れ・' ' 一覧に無い
  const plan = {
    done: ' +++--------', // 3日並んで、在庫切れのまま戻らない
    blink: ' ++--++     ', // 2日の在庫切れをはさんで戻り、そのあと一覧から消えた
    tail: ' +++++++++--', // 最後の2日が在庫切れ（また戻るかもしれない）
    long: ' ++--------+', // 8日の在庫切れのあとで戻った（別の期間）
  };
  for (let i = 0; i < E.length; i++) {
    const its = [];
    for (const [h, p] of Object.entries(plan)) if (p[i] !== ' ') its.push(I(E[i], 'm1', h, { available: p[i] === '+', publishedAt: pub }));
    its.push(I(E[i], 'm2', 'light', { roast: '浅煎り' }), I(E[i], 'm2', 'dark', { roast: '深煎り' }), I(E[i], 'm3', 'light', { roast: '浅煎り' }));
    await writeJSONL(fileOf(sh, 'shops', E[i]), [S(E[i], 'm1'), S(E[i], 'm2'), S(E[i], 'm3')]);
    await writeJSONL(fileOf(sh, 'items', E[i]), its);
    await writeJSON(fileOf(sh, 'runs', E[i]), [{ v: 1, day: E[i] }]);
  }
  db(['build', '--db', sh]);
  const t = (f) => parseCSV(readFileSync(path.join(sh, 'tables', f), 'utf8'));
  const sp = (k) => t('shops/shelf_days.csv').filter((r) => r.key === `m1:${k}`).map((r) => [r.start, r.end, r.days, r.stockouts, r.right_censored, r.end_reason]);
  assert.deepEqual(sp('done'), [[E[1], E[4], '3', '0', 'false', 'oos']], '在庫切れのまま7日たてば、在庫切れになった日で終わる');
  assert.deepEqual(sp('blink'), [[E[1], E[7], '6', '1', 'false', 'gone']], '7日より短い在庫切れは区切らずに続け、回数を残す');
  assert.deepEqual(sp('tail'), [[E[1], E[10], '9', '0', 'true', 'oos']], '在庫切れになって7日たっていなければ、終わりは決めない');
  assert.deepEqual(sp('long'), [[E[1], E[3], '2', '0', 'false', 'oos'], [E[11], '', '0', '0', 'true', '']], '7日以上の在庫切れのあとで戻ったら、別の期間');
  const mixT = t('shops/shop_assortment_mix.csv').filter((r) => r.dimension === '焙煎度');
  assert.deepEqual(mixT.filter((r) => r.shop === 'm1').map((r) => [r.value, r.shop_share_pct, r.diff_pt]), [['不明', '100', '']], '焙煎度が読めない店は、「不明」の割合だけを出し、差は出さない');
  const m2 = mixT.filter((r) => r.shop === 'm2');
  assert.deepEqual(m2.map((r) => [r.value, r.shop_share_pct, r.market_share_pct]), [['浅煎り', '50', '66.7'], ['深煎り', '50', '33.3']], '構成比は、値が読めた豆の中で比べる');
  const work2 = T('work2');
  db(['report', '--shop', 'm1', '--db', sh, '--out', work2]);
  const rep = readFileSync(path.join(work2, readdirSync(work2).find((f) => f.endsWith('.md'))), 'utf8');
  assert.ok(!rep.includes('| 焙煎度 | 不明 |') && rep.includes('値が読めなかった豆が多い見方（この店）：焙煎度 100%'), 'レポートの比べる表には「不明」を入れず、読めなかった割合を別に書く');
}

/* ---------- 手持ちの価格表を比べる・店別のレポート・データの削除 ---------- */
const work = T('work');
const sjis = path.join(work, 'mine.csv'); // Excel の「CSV（コンマ区切り）」は Shift_JIS で保存される
writeFileSync(sjis, Buffer.concat([
  Buffer.from('name,country,process,roast,grams,price\r\ntest,'),
  Buffer.from([0x83, 0x47, 0x83, 0x60, 0x83, 0x49, 0x83, 0x73, 0x83, 0x41]), // 「エチオピア」
  Buffer.from(',washed,,100,1700\r\n'),
]));
assert.match(db(['compare', '--file', sjis, '--db', syn, '--out', work]), /1件のうち、相場と比べられたのは 1件/);
const cmp = parseCSV(readFileSync(path.join(work, readdirSync(work).find((f) => f.startsWith('価格表の比較'))), 'utf8'))[0];
assert.deepEqual([cmp['国'], cmp['精製の区分'], cmp['容量帯'], cmp['比べた区分'], cmp['100gあたり']], ['エチオピア', 'ウォッシュト', '〜150g', '国×精製', '1700']);
assert.equal(Number(cmp['中央値との差（%）']), Math.round(((1700 - Number(cmp['中央値（100gあたり）'])) / Number(cmp['中央値（100gあたり）'])) * 1000) / 10);
if (hasGit) assert.match(fails(() => db(['compare', '--file', 'tests/mine.csv', '--db', syn, '--out', work])) || '', /リポジトリ/, '価格表はリポジトリの外に置く');
assert.match(db(['report', '--shop', 's1', '--db', syn, '--out', work]), /レポートを書きました（3ファイル）/);
assert.ok(readFileSync(path.join(work, readdirSync(work).find((f) => f.endsWith('.md'))), 'utf8').includes('店別の比較レポート'));
db(['forget', '--shop', 's3', '--db', syn, '--yes']);
for (const d of D) assert.ok(!(await readJSONL(fileOf(syn, 'items', d))).some((r) => r.shop === 's3'), '消した店の豆は観測ログから消える');
assert.ok(!table('clean/shops.csv').some((r) => r.shop === 's3'));
assert.ok(!readFileSync(path.join(syn, 'exports', '観測', '2026-10', `${D[2]}.csv`), 'utf8').includes('s3:'), 'Excel 用の観測からも消える');

/* ---------- バックフィル（git の履歴の data/beans.json から） ---------- */
if (hasGit) {
  const repo = T('repo');
  const commit = (iso) => execFileSync('git', ['commit', '-qam', iso], { cwd: repo, stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso } });
  execFileSync('git', ['init', '-q'], { cwd: repo });
  mkdirSync(path.join(repo, 'data'));
  const conf = { shops: [{ id: 'x', name: 'X', url: 'https://x.test/', terms: { status: 'ok', commercial: 'ok' } }, { id: 'y', name: 'Y', url: 'https://y.test/', terms: { status: 'ok', commercial: 'ng' } }] };
  const bean = (shop, id, price, day, name = `Ethiopia ${id}`) => ({ id: `${shop}:${id}`, shop, name, url: `https://${shop}.test/products/${id}`, country: 'エチオピア', processGroups: ['ウォッシュト'], price, grams: 100, checkedAt: day });
  const put = (iso, beans) => {
    writeFileSync(path.join(repo, 'data', 'beans.json'), JSON.stringify({ generatedAt: iso, beans, errors: [], skipped: [] }));
    writeFileSync(path.join(repo, 'data', 'shops.json'), JSON.stringify(conf));
    writeFileSync(path.join(repo, 'data', 'cache.json'), JSON.stringify({ _v: 2, 'x:blendy': { data: { is_coffee_beans: true, single_origin: false } } }));
  };
  put('2026-10-01T01:00:00.000Z', [bean('x', 'a', 1800, '2026-10-01'), bean('x', 'mug', 2000, '2026-10-01', 'ロゴ入りマグカップ'), bean('x', 'blendy', 1600, '2026-10-01'), bean('y', 'a', 1700, '2026-10-01')]);
  execFileSync('git', ['add', '-A'], { cwd: repo });
  commit('2026-10-01T01:00:00Z');
  put('2026-10-02T01:00:00.000Z', [bean('x', 'a', 18, '2026-10-02'), bean('x', 'b', 12, '2026-10-02')]); // ドルで受け取っていた日
  commit('2026-10-02T01:00:00Z');
  put('2026-10-03T01:00:00.000Z', [bean('x', 'a', 1800, '2026-10-03')]);
  commit('2026-10-03T01:00:00Z');
  const bf = T('bf');
  await writeJSONL(fileOf(bf, 'shops', '2026-10-03'), [S('2026-10-03', 'x')]); // すでに記録がある日
  await writeJSONL(fileOf(bf, 'items', '2026-10-03'), []);
  assert.match(db(['backfill', '--db', bf, '--repo', repo, '--since', '2026-09-30']), /2日分（2026-10-01 〜 2026-10-02）/);
  const b1 = await readJSONL(fileOf(bf, 'items', '2026-10-01'));
  assert.deepEqual(b1.map((r) => r.key).sort(), ['x:a', 'x:blendy'], 'グッズと、商業利用を禁止しているお店の豆は入れない');
  assert.equal(b1.find((r) => r.key === 'x:blendy').single, false, 'いまブレンドと分かっている豆は、ブレンドとして入れる');
  assert.ok(b1.every((r) => r.how === 'backfill' && r.backfill.scope === 'site' && r.backfill.price === 'min-size'), 'サイト表示分だけ・最小容量の価格だけの印');
  assert.equal((await readJSONL(fileOf(bf, 'shops', '2026-10-01'))).find((s) => s.shop === 'y').status, 'excluded');
  assert.ok((await readJSONL(fileOf(bf, 'items', '2026-10-02'))).every((r) => r.variants[0].price === null && r.backfill.priceDropped === 'currency'), 'ドルで受け取っていた日の価格は空にする');
  assert.deepEqual(await readJSONL(fileOf(bf, 'items', '2026-10-03')), [], 'すでに記録がある日は書きかえない');
  assert.ok(existsSync(path.join(bf, 'tables', 'clean', 'beans.csv')), 'バックフィルのあと、表も作りなおす');
}

/* ---------- 毎日の点検（DB の分） ---------- */
{
  const h = T('health');
  const beansF = path.join(h, 'beans.json');
  const shopsF = path.join(h, 'shops.json');
  const hdb = path.join(h, 'db');
  writeFileSync(beansF, JSON.stringify({ generatedAt: new Date().toISOString(), errors: [], skipped: [], beans: [
    { id: 'h1:a', shop: 'h1', name: 'A', price: 1800, checkedAt: todayJST }, { id: 'h1:b', shop: 'h1', name: 'B', price: 2000, checkedAt: todayJST },
    { id: 'h2:a', shop: 'h2', name: 'C', price: 1900, checkedAt: todayJST },
  ] }));
  writeFileSync(shopsF, JSON.stringify({ shops: [{ id: 'h1', name: 'H1', enabled: true, terms: { status: 'ok', commercial: 'ok' } }, { id: 'h2', name: 'H2', enabled: true, terms: { status: 'ok', commercial: 'ng' } }] }));
  await writeJSONL(fileOf(hdb, 'shops', todayJST), [S(todayJST, 'h1'), S(todayJST, 'h2', 'excluded')]);
  await writeJSONL(fileOf(hdb, 'items', todayJST), [I(todayJST, 'h1', 'a'), I(todayJST, 'h1', 'b')]);
  await writeJSON(fileOf(hdb, 'runs', todayJST), [{ v: 1, day: todayJST }]);
  const health = (env) => {
    try { return { ok: true, out: node(['scripts/health.mjs'], { BEANS_FILE: beansF, SHOPS_FILE: shopsF, HEALTH_OUT: '', DB_DIR: hdb, DB_ON: '', DB_STEPS: '', ...env }) }; } catch (e) { return { ok: false, out: String(e.stdout) }; }
  };
  let r = health({ DB_ON: 'true', DB_STEPS: 'success/success/success' });
  assert.ok(r.ok && /### 豆の販売情報DB/.test(r.out) && /記録 1店・豆 2件/.test(r.out), r.out);
  assert.ok(!/¥|1800|2000|1900/.test(r.out.split('### 豆の販売情報DB')[1]), 'DB の点検には価格などの中身を書かない');
  r = health({ DB_ON: 'true', DB_STEPS: 'success/failure/skipped' });
  assert.ok(!r.ok && /記録 失敗/.test(r.out), '記録か保存に失敗したら「問題あり」');
  r = health({ DB_ON: 'true', DB_STEPS: 'failure/skipped/skipped' });
  assert.ok(!r.ok && /取りこみ 失敗/.test(r.out) && /Deploy keys に鍵があるか/.test(r.out), '取りこみに失敗したら、よくある原因（鍵の登録漏れなど）も知らせる');
  await writeJSONL(fileOf(hdb, 'items', todayJST), [I(todayJST, 'h1', 'a')]);
  r = health({ DB_ON: 'true', DB_STEPS: 'success/success/success' });
  assert.ok(!r.ok && /2件のうち 1件/.test(r.out), 'サイトに載せた豆が観測に入っていなければ知らせる（商業利用 NG の店は数えない）');
  rmSync(fileOf(hdb, 'runs', todayJST));
  r = health({ DB_ON: 'true', DB_STEPS: 'success/success/success' });
  assert.ok(!r.ok && /観測ログがありません/.test(r.out), '今日の観測ログが無ければ知らせる');
  r = health({ DB_ON: 'false' });
  assert.ok(r.ok && /保存先が設定されていない/.test(r.out), '保存先が未設定なら、警告だけで「問題なし」');
  r = health({});
  assert.ok(r.ok && !/豆の販売情報DB/.test(r.out), '手元（DB_ON なし）では DB の点検はしない');
}

for (const p of dirs) if (existsSync(p)) rmSync(p, { recursive: true, force: true });
console.log('豆の販売情報DB のチェックに通りました');
