// 入口のページ（scripts/pages.mjs）を、作りものの豆で確かめる（ネット接続なし。お店にはアクセスしない）
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildPages } from '../scripts/pages.mjs';
import { GROUPS, PAGES } from '../scripts/pages-list.mjs';

const html = readFileSync('index.html', 'utf8');
const bean = (id, x) => ({ id: `${x.shop || 'a'}:${id}`, shop: 'a', name: id, url: `https://a.test/products/${id}`, price: 2000, grams: 100, firstSeen: '2026-11-01', checkedAt: '2026-12-20', ...x });
const data = (beans, more = {}) => ({
  generatedAt: '2026-12-19T18:30:00.000Z', // 日本時間では 12月20日 3:30
  contact: 'https://github.com/me/repo/issues',
  shops: { a: { name: 'A店 & "珈琲"', url: 'https://a.test/' }, b: { name: 'B店', url: 'https://b.test/' } },
  beans, ...more,
});
const BEANS = [
  bean('berry-eth', { country: 'エチオピア', region: 'グジ', notes: ['ストロベリー', 'ジャスミン'], processGroups: ['ナチュラル'], varieties: ['エチオピア原種'], altitude: '1,900m' }),
  bean('choco-col', { shop: 'b', url: 'https://b.test/choco-col', country: 'コロンビア', notes: ['チョコレート', 'カシス'], processGroups: ['ウォッシュト'], price: 1500, grams: 200 }),
  bean('geisha-high', { country: 'パナマ', maker: 'エスメラルダ', makerKind: '農園', notes: ['ジャスミン'], varieties: ['ゲイシャ'], price: 9000, grams: 100, firstSeen: '2026-12-18' }),
  bean('geisha-low', { shop: 'b', url: 'https://b.test/geisha-low', country: 'エチオピア', notes: ['紅茶'], varieties: ['ゲイシャ'], price: 6000, grams: 200, firstSeen: '2026-12-10' }),
  bean('geisha-nog', { country: 'コロンビア', varieties: ['ゲイシャ'], price: 1000, grams: undefined, from: true }),
  bean('decaf', { name: '【デカフェ】 メキシコ', country: 'メキシコ', notes: ['ナッツ'], checkedAt: '2026-12-17' }),
  bean('nasty', { name: '<script>alert(1)</script> & "x"', url: 'https://a.test/p?a=1&b="x"', country: 'ケニア', region: '<b>', notes: ['オレンジ', '<i>'], producer: '"><img src=x>' }),
];
const made = buildPages({ html, data: data(BEANS) });
const page = (slug, from = made) => from.files[`beans/${slug}/index.html`];
const goes = (s) => [...s.matchAll(/<a class="go" href="([^"]+)"/g)].map((m) => m[1].replace(/^https:\/\/[ab]\.test\/(products\/)?/, ''));
const one = (s, re, what) => { const m = [...s.matchAll(re)]; assert.equal(m.length, 1, `${what}は1つ`); return m[0][1]; };

/* ---------- どのページにも要るもの ---------- */
assert.deepEqual(Object.keys(made.files).sort(), [...PAGES.map((p) => `beans/${p.slug}/index.html`), 'sitemap.xml'].sort(), '一覧にあるページを、すべて作る');
const SITE = one(html, /<link rel="canonical" href="([^"]+)">/g, 'サイト本体の正規のアドレス');
const seen = { title: new Set(), desc: new Set(), h1: new Set() };
for (const p of PAGES) {
  const s = page(p.slug);
  seen.title.add(one(s, /<title>([^<]+)<\/title>/g, '題名'));
  seen.desc.add(one(s, /<meta name="description" content="([^"]+)">/g, '説明'));
  seen.h1.add(one(s, /<h1>([\s\S]*?)<\/h1>/g, '見出し').replace(/<[^>]+>/g, ''));
  const has = goes(s).length > 0;
  assert.equal(/<link rel="canonical" href="([^"]+)">/.exec(s)?.[1], has ? `${SITE}beans/${p.slug}/` : undefined, `${p.slug} の正規のアドレス`);
  assert.equal(/<meta name="robots" content="noindex">/.test(s), !has, `${p.slug}：豆があるページだけを、検索結果に出す`);
  assert.equal(made.files['sitemap.xml'].includes(`${SITE}beans/${p.slug}/<`), has, `${p.slug}：豆があるページだけを、サイトマップに入れる`);
  assert.ok(!/undefined|NaN|\[object|>null</.test(s.replace(/<script>[\s\S]*?<\/script>/g, '')), `${p.slug} に、書きもれが無い`);
  assert.ok(!/<script>alert|<img src=x|<b>|<i>/.test(s), `${p.slug}：お店の書いた文字は、そのままの文字として出す`);
  const ld = JSON.parse(one(s, /<script type="application\/ld\+json">([\s\S]*?)<\/script>/g, 'パンくずの情報'));
  assert.deepEqual([ld.itemListElement[0].item, ld.itemListElement.at(-1).item], [SITE, `${SITE}beans/${p.slug}/`], `${p.slug} のパンくず`);
  assert.equal(ld.itemListElement.length, p.parent ? 3 : 2);
  // 決まりで要る表示：いつ時点か、外部送信の案内、連絡先
  assert.match(s, /外部送信について<\/a>/, `${p.slug} に、外部送信の案内がある`);
  assert.match(s, /href="https:\/\/github\.com\/me\/repo\/issues"/, `${p.slug} に、連絡先がある`);
  if (/<meta name="description" content="[^"]*¥/.test(s)) assert.match(s, /<meta name="description" content="[^"]*¥[\d,]+（12月20日時点）。/, `${p.slug}：検索結果に出る説明の値段にも、いつ時点かを書く`);
  if (has) assert.match(s, /価格・在庫は<time[^>]*>12月20日 3:30<\/time>時点のもので、送料は別です。最新の情報は各販売店でご確認ください。/, `${p.slug} に、いつ時点の値段かを出す`);
  // ページの中のリンクの行き先が、どれもある
  for (const [, href] of s.matchAll(/<a [^>]*href="(\.\.\/[^"]*)"/g)) {
    const u = new URL(href.replace(/&amp;/g, '&'), `https://x.test/beans/${p.slug}/`);
    const file = u.pathname === '/' ? 'index.html' : `${u.pathname.slice(1)}index.html`;
    assert.ok(file === 'index.html' || made.files[file], `${p.slug} のリンク先 ${href} がある`);
    if (u.hash) assert.match(html, new RegExp(`id="${u.hash.slice(1)}"`), `${href} の場所が、サイト本体にある`);
  }
}
for (const [k, v] of Object.entries(seen)) assert.equal(v.size, PAGES.length, `${k} が、ほかのページと重ならない`);

/* ---------- 載せる豆と、並び順 ---------- */
assert.deepEqual(goes(page('berry')).sort(), ['berry-eth', 'choco-col'], 'ベリー（カシスも入る）');
assert.deepEqual(goes(page('fruity')).sort(), ['berry-eth', 'choco-col'], 'フルーティーは、果物の4つの味');
assert.deepEqual(goes(page('floral')).sort(), ['berry-eth', 'geisha-high']);
assert.deepEqual(goes(page('ethiopia')).sort(), ['berry-eth', 'geisha-low']);
assert.deepEqual(goes(page('natural')), ['berry-eth']);
assert.deepEqual(goes(page('decaf')), ['decaf'], 'デカフェ');
assert.deepEqual(goes(page('geisha')), ['geisha-low', 'geisha-high', 'geisha-nog'], '100gあたりが安い順。量がわからない豆は最後');
assert.match(page('geisha'), /<dt>100gあたり<\/dt><dd>¥3,000〜¥9,000/, '値段の幅（量がわからない豆は数えない）');
assert.ok(!/半分は/.test(page('geisha')), '豆が少ないときは、まん中の値段を出さない');
assert.deepEqual(goes(page('new')), ['geisha-high', 'geisha-low'], '新着は14日以内の豆だけを、新しい順に');
assert.ok(page('new').indexOf('12月18日に載った豆') < page('new').indexOf('12月10日に載った豆'));
assert.ok(!goes(page('guatemala')).length && /いまは、在庫のある豆が載っていません/.test(page('guatemala')), '豆が無いページも、アドレスは残す');
assert.match(page('decaf'), /12月17日時点の情報です/, 'その日に確かめられなかった豆には、確かめた日を出す');
{ // 8件以上なら、まん中の値段も出す
  const many = buildPages({ html, data: data(Array.from({ length: 8 }, (_, i) => bean(`k${i}`, { country: 'ケニア', price: 1000 + i * 100 }))) });
  assert.match(page('kenya', many), /¥1,000〜¥1,700 <span>（半分は¥1,350以下）/);
}

/* ---------- サイト本体へのリンク（条件を選んだ状態で開く） ---------- */
const query = (slug, text) => {
  const m = [...page(slug).matchAll(/<a class="(?:sg|btn)[^"]*"[^>]*href="\.\.\/\.\.\/([^"]*)">(.*?)<\/a>/g)].find((x) => x[2].replace(/<[^>]+>/g, '') === text);
  assert.ok(m, `${slug} に「${text}」がある`);
  return Object.fromEntries(new URLSearchParams(m[1].replace(/&amp;/g, '&')));
};
assert.deepEqual(query('ethiopia', '花1件'), { c: 'エチオピア', t: 'floral' });
assert.deepEqual(query('berry', 'チョコ・ナッツ1件'), { t: 'berry|choco' }, '合わせて感じる風味は、2つとも選んで開く');
assert.deepEqual(query('geisha', '予算や品種も選んで、さらに絞り込む'), { v: 'ゲイシャ', sort: 'price' });
assert.deepEqual(query('decaf', '予算や品種も選んで、さらに絞り込む'), { d: '1', sort: 'price' });
assert.deepEqual(query('new', 'すべての豆を、新着順で見る'), { sort: 'new' });
for (const k of ['t', 'c', 'p', 'v', 's', 'd']) assert.ok(html.includes(`param: '${k}'`), `サイト本体が ?${k}= を受け取る`);

/* ---------- 広告（PR）の表示 ---------- */
assert.ok(!PAGES.some((p) => /class="pr"|「PR」は|sponsored/.test(page(p.slug))), '広告が無ければ、PR は出さない');
{
  const ad = buildPages({ html, data: data(BEANS, { shops: { a: { name: 'A店', url: 'https://a.test/', ad: 'affiliate' }, b: { name: 'B店', url: 'https://b.test/' } } }) });
  const s = page('ethiopia', ad);
  assert.equal(s.match(/class="pr"/g).length, 1, '広告のお店の豆にだけ PR が付く');
  assert.match(s, /「PR」は広告・アフィリエイトを含む掲載です（並び順には影響しません）/);
  assert.equal(s.match(/ sponsored"/g).length, 1, '検索サイトにも、広告のリンクだと伝える');
  assert.deepEqual(goes(s), goes(page('ethiopia')), '広告の有無で、並び順は変わらない');
}

/* ---------- お店を止めたら、どのページからも消える ---------- */
{
  const d = data(BEANS);
  delete d.shops.b;
  const text = Object.values(buildPages({ html, data: d }).files).join('\n');
  assert.ok(!/b\.test|B店|choco-col|geisha-low/.test(text), '止めたお店の豆も店名も残らない');
}

/* ---------- サイトマップの日付：中身が変わったページだけ、新しくする ---------- */
{
  const days = (r) => Object.fromEntries([...r.files['sitemap.xml'].matchAll(/<loc>([^<]+)<\/loc><lastmod>([^<]+)</g)].map((m) => [m[1].replace(SITE, ''), m[2]]));
  assert.equal(days(made)['beans/ethiopia/'], '2026-12-20', '日付は日本時間');
  const next = { generatedAt: '2026-12-20T18:30:00.000Z' };
  const checked = BEANS.map((b) => (b.id === 'a:decaf' ? b : { ...b, checkedAt: '2026-12-21' }));
  const again = buildPages({ html, data: data(checked, next), before: made.files });
  assert.deepEqual([...new Set(Object.values(days(again)))], ['2026-12-20'], '集めた日時だけが変わっても、日付は変えない');
  assert.match(page('ethiopia', again), /12月21日 3:30/, 'ページの「時点」は新しくなる');
  const cheaper = checked.map((b) => (b.id === 'a:berry-eth' ? { ...b, price: 1800 } : b));
  const changed = buildPages({ html, data: data(cheaper, next), before: again.files });
  assert.deepEqual([days(changed)['beans/ethiopia/'], days(changed)['beans/decaf/'], days(changed)['']], ['2026-12-21', '2026-12-20', '2026-12-21'], '値段が変わった豆のページだけ、新しい日付になる');
}

/* ---------- サイト本体・公開中のファイルとのそろい ---------- */
const nav = one(html, /<nav class="entry"[^>]*>([\s\S]*?)<\/nav>/g, '「味や産地ごとに見る」');
const inNav = [...nav.matchAll(/<dt>([^<]+)<\/dt><dd>(.*?)<\/dd>/g)].map((m) => [m[1], [...m[2].matchAll(/<a href="beans\/([^/]+)\/">([^<]+)<\/a>/g)].map((x) => [x[1], x[2]])]);
assert.deepEqual(inNav, GROUPS.map((g) => [g, PAGES.filter((p) => p.group === g).map((p) => [p.slug, p.label])]), 'サイト本体のリンクと、ページの一覧が同じ');
for (const re of [/<meta property="og:url" content="([^"]+)">/g, /"@type":"WebSite"[^}]*"url":"([^"]+)"/g]) assert.equal(one(html, re, 'サイトのアドレス'), SITE, 'サイトのアドレスが、どこも同じ');
assert.equal(one(html, /<meta property="og:image" content="([^"]+)">/g, 'SNS 用の画像'), `${SITE}og.png`);
assert.deepEqual([readFileSync('og.png').readUInt32BE(16), readFileSync('og.png').readUInt32BE(20)], [1200, 630], 'SNS 用の画像の大きさ');
assert.deepEqual(readdirSync('beans').sort(), PAGES.map((p) => p.slug).sort(), 'beans/ に、一覧に無い古いページが残っていない');
for (const p of PAGES) assert.ok(existsSync(`beans/${p.slug}/index.html`));
assert.ok(PAGES.every((p) => !p.parent || PAGES.some((x) => x.slug === p.parent)));
assert.equal(/const NEW_DAYS = (\d+);/.exec(html)[1], '14', 'NEW_DAYS を変えたら、scripts/pages-list.mjs の「この2週間」も直す');
const ga = /var GA_ID = '([^']*)'/;
assert.equal(ga.exec(page('tea'))[1], ga.exec(html)[1], '解析のタグは、サイト本体と同じ');
{ // 外部送信の案内は、解析を使っているかどうかに合わせる
  const notice = (id) => /<h2 class="next">外部送信について<\/h2>\n<p>(.*?)<\/p>/.exec(page('tea', buildPages({ html: html.replace(ga, `var GA_ID = '${id}'`), data: data(BEANS) })))[1];
  assert.match(notice('G-TEST'), /Google Fonts、サイトの使われ方を知るために Google アナリティクスを使っています.*止め方/);
  assert.ok(!/アナリティクス|止め方/.test(notice('')) && /Google Fonts を使っています/.test(notice('')), '解析の ID を外したら、案内からも消える');
}

/* ---------- 自動の実行：集める → ページを作る → 保存する ---------- */
for (const f of ['collect.yml', 'manage.yml']) {
  const y = readFileSync(`.github/workflows/${f}`, 'utf8');
  const at = ['node scripts/collect.mjs', 'node scripts/pages.mjs', 'save-data.sh'].map((x) => y.indexOf(x));
  assert.ok(at[0] > 0 && at[0] < at[1] && at[1] < at[2], `${f}：豆を集めたあと、保存する前にページを作りなおす`);
  assert.match(y, /- name: 変更を保存する\n(?: +id: save\n)? +if: \$\{\{ !cancelled\(\) && steps\.collect\.outcome == 'success' \}\}/, `${f}：ページ作りに失敗しても、豆のデータは保存する`);
}
const tmp = mkdtempSync(path.join(tmpdir(), 'shirube-pages-'));
try {
  const run = (d, out) => {
    writeFileSync(path.join(tmp, 'beans.json'), JSON.stringify(d));
    try { return { ok: true, text: execFileSync('node', ['scripts/pages.mjs'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, DATA_DIR: tmp, PAGES_DIR: path.join(tmp, out), GITHUB_STEP_SUMMARY: '' } }) }; } catch (e) { return { ok: false, text: String(e.stderr) }; }
  };
  mkdirSync(path.join(tmp, 'out'));
  const r = run(data([...BEANS, ...Array.from({ length: 5 }, (_, i) => bean(`br${i}`, { country: 'ブラジル' }))]), 'out');
  assert.ok(r.ok && /22ページ/.test(r.text) && /ページを足せそうな産地（5件以上）: ブラジル（5件）/.test(r.text) && /検索結果に出さない指定にしたページ: .*グアテマラ/.test(r.text), r.text);
  assert.equal(readdirSync(path.join(tmp, 'out', 'beans')).length, PAGES.length);
  mkdirSync(path.join(tmp, 'bad'));
  const bad = run({ ...data(BEANS), generatedAt: null }, 'bad');
  assert.ok(!bad.ok && /入口のページを作れませんでした/.test(bad.text) && !readdirSync(path.join(tmp, 'bad')).length, 'データがおかしいときは失敗にして、何も書かない');

  // 保存：作ったページもいっしょに送る。ページがまだ無くても、データは保存する
  const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' } });
  const origin = path.join(tmp, 'origin.git'); const bot = path.join(tmp, 'bot');
  git(tmp, 'init', '-q', '--bare', '-b', 'main', origin);
  git(tmp, 'clone', '-q', origin, bot);
  mkdirSync(path.join(bot, 'data')); mkdirSync(path.join(bot, '.github'));
  cpSync('.github/save-data.sh', path.join(bot, '.github', 'save-data.sh'));
  writeFileSync(path.join(bot, 'data', 'beans.json'), '1\n');
  git(bot, 'add', '.'); git(bot, 'commit', '-q', '-m', 'init'); git(bot, 'push', '-q', 'origin', 'HEAD:main');
  const save = () => execFileSync('bash', ['.github/save-data.sh', 'テスト'], { cwd: bot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GITHUB_REF_NAME: 'main' } });
  writeFileSync(path.join(bot, 'data', 'beans.json'), '2\n');
  assert.match(save(), /保存しました/, 'ページがまだ無くても、データを保存する');
  mkdirSync(path.join(bot, 'beans', 'tea'), { recursive: true });
  writeFileSync(path.join(bot, 'beans', 'tea', 'index.html'), 'x\n'); writeFileSync(path.join(bot, 'sitemap.xml'), 'y\n'); writeFileSync(path.join(bot, 'memo.txt'), 'z\n');
  assert.match(save(), /保存しました/);
  assert.deepEqual(git(origin, 'ls-tree', '-r', '--name-only', 'main').trim().split('\n').sort(), ['.github/save-data.sh', 'beans/tea/index.html', 'data/beans.json', 'sitemap.xml'], '送るのは、データと、作ったページだけ');
} finally { rmSync(tmp, { recursive: true, force: true }); }

console.log('入口のページのチェックに通りました');
