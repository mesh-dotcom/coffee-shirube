#!/usr/bin/env node
/*
  入口のページ（beans/○○/）とサイトマップ（sitemap.xml）を作る

  検索サイトから来た人が、味・産地・精製などのページから入れるようにするための、JavaScript なしで読めるページ。
  data/beans.json と index.html を読むだけで、お店には一切アクセスしない。毎日の収集と「お店の管理」のあとに、自動で作りなおす。

    node scripts/pages.mjs      （npm run pages）

  ・どのページを作るか、説明の文章 → scripts/pages-list.mjs
  ・見た目（CSS）、風味の分け方、おすすめ順、解析のタグ、サイトのアドレス → index.html のものをそのまま使う
  ・載せるのは、サイト本体と同じ事実の項目と、お店の商品ページへのリンクだけ
  ・豆が1つも無いページは、アドレスは残したまま、検索結果に出さない指定（noindex）にして、サイトマップからも外す
*/
import path from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { readJSON, stepSummary } from './lib.mjs';
import { PAGES, GROUPS } from './pages-list.mjs';

const BRAND = '珈琲しるべ';
const TOP = '../../'; // 入口のページから見た、サイト本体の場所
const MANY = 8;       // 「半分は ¥◯以下」を出す、最低の件数（少ないと、かたよった数字になるため）
const FACET_MAX = 6;  // 「この中から絞り込む」の1項目に出す数

/* ===== 小道具（サイト本体と同じ書き方） ===== */
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const toKata = (s) => s.replace(/[ぁ-ゖ]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60));
const yen = (n) => '¥' + Number(n).toLocaleString('ja-JP');
const jstDay = (iso) => new Date(Date.parse(iso) + 9 * 3600e3).toISOString().slice(0, 10);
const mdOf = (day) => { const m = /^\d{4}-(\d{2})-(\d{2})/.exec(day || ''); return m ? `${Number(m[1])}月${Number(m[2])}日` : ''; };
const isAd = (v) => v === 'paid' || v === 'affiliate';
const uniq = (a) => [...new Set(a)];
const EXT = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 4h6v6"/><path d="M20 4l-9 9"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>';

/* ===== index.html から、共有する部分を取り出す ===== */
function readSite(html) {
  const need = (re, what) => { const m = html.match(re); if (!m) throw new Error(`index.html に${what}が見つかりません`); return m[1]; };
  const block = (name) => need(new RegExp(`/\\* ${name}:START[\\s\\S]*?\\*/([\\s\\S]*?)/\\* ${name}:END \\*/`), `「${name}:START」〜「${name}:END」`);
  const shared = new Function('toKata', `${block('TASTES')}; ${block('RANK')}; return { TASTES, TASTE, tastesOf, isDecaf, scoreOf, interleave };`)(toKata);
  return {
    ...shared,
    url: need(/<link rel="canonical" href="(https:\/\/[^"]+\/)">/, 'サイトのアドレス（canonical）'),
    image: need(/<meta property="og:image" content="([^"]+)">/, ' og:image'),
    ga: /var GA_ID = '[^']+'/.test(html), // 解析の測定 ID が入っているか
    head: need(/<!-- HEAD:START[\s\S]*?-->\n([\s\S]*?)<!-- HEAD:END -->/, '「HEAD:START」〜「HEAD:END」').trim(),
    css: need(/<style>([\s\S]*?)<\/style>/, ' <style>'),
    newDays: Number(need(/const NEW_DAYS = (\d+);/, ' NEW_DAYS')),
  };
}

// サイト本体の CSS から、このページで使っている部品の分だけを取り出す（見た目を1か所で決めて、ページは軽くする）
function pickCSS(css, html) {
  const used = new Set([...html.matchAll(/\sclass="([^"]*)"/g)].flatMap((m) => m[1].split(/\s+/)));
  const keep = (sel) => !sel.includes('#') && [...sel.matchAll(/\.([\w-]+)/g)].every((m) => used.has(m[1]));
  const walk = (s) => {
    let out = '';
    for (let i = 0; ;) {
      const open = s.indexOf('{', i);
      if (open < 0) return out;
      let end = open + 1;
      for (let depth = 1; depth; end++) {
        if (end >= s.length) throw new Error('index.html の CSS の { } の数が合っていません');
        if (s[end] === '{') depth++; else if (s[end] === '}') depth--;
      }
      const head = s.slice(i, open).trim();
      const body = s.slice(open + 1, end - 1).trim();
      if (/^@(media|supports)/.test(head)) { const inner = walk(body); if (inner) out += `${head}{\n${inner}}\n`; } else {
        const sels = head.split(',').map((x) => x.trim()).filter(keep);
        if (sels.length) out += `${sels.join(',')}{${body}}\n`;
      }
      i = end;
    }
  };
  return walk(css.replace(/\/\*[\s\S]*?\*\//g, ''));
}

// 入口のページだけで使う見た目
const CSS = `.brand,a.favbtn{color:inherit;text-decoration:none}
.crumb{margin-top:16px;font-size:12.5px;color:var(--muted)}
.crumb ol{list-style:none;margin:0;padding:0;display:flex;flex-wrap:wrap}
.crumb li+li::before{content:"›";margin-inline:7px}
.crumb a{color:inherit;text-underline-offset:3px}
.hero{padding-top:8px}
.intro{margin-top:14px;max-width:44em}
.intro p{margin:0 0 8px;text-wrap:pretty}
.facts{margin:16px 0 0;padding:2px 0 2px 14px;border-left:3px solid var(--tc,var(--accent));display:grid;gap:3px}
.facts div{display:grid;grid-template-columns:7em minmax(0,1fr);gap:10px;align-items:baseline}
.facts dt{font-size:13px;color:var(--muted)}
.facts dd{margin:0;font-weight:600;font-variant-numeric:tabular-nums}
.facts dd span{display:inline-block;font-weight:400;font-size:13px;color:var(--muted)}
a.tc{color:inherit;text-decoration:none}
.fcs{margin:0;display:grid;gap:8px}
.fcs div{display:grid;grid-template-columns:4.4em minmax(0,1fr);align-items:center;gap:6px}
.fcs dt{font-size:13px;line-height:1.45;color:var(--muted)}
.fcs dd{margin:0 -16px 0 0;padding:2px 16px 2px 2px;display:flex;gap:8px;overflow-x:auto;scrollbar-width:none}
.fcs dd::-webkit-scrollbar{display:none}
@media (min-width:720px){.fcs dd{flex-wrap:wrap;overflow:visible;margin:0;padding:0}}
.sg{flex:none;color:inherit;text-decoration:none;white-space:nowrap}
.sg:hover{border-color:var(--dash)}
.sg i{width:9px;height:9px;border-radius:50%;background:var(--tc)}
.tp{cursor:default}
.results .sh{margin-top:0}
.sh h2 .n{margin-left:8px;font-weight:400;font-size:13px;color:var(--muted)}
.day{margin:26px 0 14px;font-size:14.5px;font-weight:600}
.day .n{margin-left:8px;font-weight:400;font-size:13px;color:var(--muted)}
.cta{margin:22px 0 0;display:flex}
a.btn{flex:1;display:flex;align-items:center;justify-content:center;padding:8px 18px;text-align:center;text-decoration:none}
@media (min-width:720px){a.btn{flex:none;padding-inline:34px}}
.entry a[aria-current]{border-color:var(--accent);background:var(--accent-soft);font-weight:600}
`;

/* ===== ページの部品 ===== */
export function buildPages({ html, data, before = {} }) {
  const site = readSite(html);
  const { TASTES, TASTE, tastesOf, isDecaf, scoreOf, interleave } = site;
  const shops = data.shops || {};
  const gen = Date.parse(data.generatedAt);
  if (Number.isNaN(gen)) throw new Error('data/beans.json に、集めた日時（generatedAt）がありません');
  const day = jstDay(data.generatedAt);
  const clock = new Date(gen).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const beans = (data.beans || []).filter((b) => shops[b.shop]).map((b) => {
    const x = { ...b, _tastes: tastesOf(b.notes), _decaf: isDecaf(b), _per: b.price && b.grams ? Math.round(b.price / b.grams * 100) : null };
    x._new = !!b.firstSeen && gen - Date.parse(b.firstSeen) <= site.newDays * 864e5;
    x._ad = isAd(b.ad) || isAd(shops[b.shop].ad);
    x._asof = b.checkedAt && b.checkedAt < day ? b.checkedAt : null;
    x._score = scoreOf(x);
    return x;
  });

  // 項目ごとの、値の取り出し方と、サイト本体のアドレスでの名前（index.html の FACETS と同じ）
  const FACETS = {
    taste: { title: '風味', param: 't', values: (b) => b._tastes, show: (v) => TASTE[v].short },
    country: { title: '産地', param: 'c', values: (b) => (b.country ? [b.country] : []) },
    process: { title: '精製', param: 'p', values: (b) => b.processGroups || [] },
    variety: { title: '品種', param: 'v', values: (b) => b.varieties || [] },
    shop: { title: 'お店', param: 's', values: (b) => [b.shop], show: (v) => shops[v].name },
  };
  const picks = (p) => { const k = Object.keys(p.pick)[0]; return [k, [].concat(p.pick[k])]; };
  const beansOf = (p) => {
    const [k, vals] = picks(p);
    if (k === 'decaf') return beans.filter((b) => b._decaf);
    if (k === 'fresh') return beans.filter((b) => b._new);
    return beans.filter((b) => FACETS[k].values(b).some((v) => vals.includes(v)));
  };
  const big = 1e9;
  const inOrder = (p, list) => {
    if (p.sort === 'price') return [...list].sort((a, b) => (a._per ?? big) - (b._per ?? big) || (a.price ?? big) - (b.price ?? big));
    const best = interleave([...list].sort((a, b) => b._score - a._score));
    return p.sort === 'new' ? best.sort((a, b) => String(b.firstSeen).localeCompare(String(a.firstSeen))) : best;
  };
  // サイト本体を、そのページと同じ条件で開くアドレス。extra で条件を足す
  const appURL = (p, extra) => {
    const q = new URLSearchParams();
    const [k, vals] = picks(p);
    if (k === 'decaf') q.set('d', '1'); else if (k !== 'fresh') q.set(FACETS[k].param, vals.join('|'));
    if (extra) q.set(FACETS[extra.k].param, extra.k === k ? uniq([...vals, extra.v]).join('|') : extra.v);
    if (p.sort) q.set('sort', p.sort);
    const s = q.toString();
    return TOP + (s ? `?${s}` : '');
  };

  const priceHTML = (b) => {
    let s;
    if (b.price == null) s = '<p class="price"><span class="g">価格はお店のページで</span></p>';
    else if (b.grams) s = `<p class="price">${yen(b.price)}<span class="g"> / ${b.grams}g</span></p>${b.grams !== 100 ? `<p class="per">100gあたり ${yen(b._per)}</p>` : ''}`;
    else s = `<p class="price">${yen(b.price)}${b.from ? '<span class="g">〜</span>' : ''}</p><p class="per">容量はお店のページで</p>`;
    return s + (b._asof ? `<p class="asof">${mdOf(b._asof)}時点の情報です</p>` : '');
  };
  const card = (b) => {
    const shop = shops[b.shop].name;
    const badges = (b._new ? '<span class="new">NEW</span>' : '') + (b._ad ? '<span class="pr">PR<span class="vh">（広告を含む掲載）</span></span>' : '');
    const chips = b._tastes.map((id) => `<span class="tp t-${id}"><i aria-hidden="true"></i>${esc(TASTE[id].short)}</span>`).join('') + (b._decaf ? '<span class="tp dc">デカフェ</span>' : '');
    const rows = [
      ['品種', (b.varieties || []).map(esc).join('、')],
      ['精製', (b.processGroups || []).map(esc).join('＋') + (b.processGroups?.length && b.processNote ? `<span class="pnote">（${esc(b.processNote)}）</span>` : '')],
      ['標高', b.altitude && esc(b.altitude)], ['焙煎', b.roast && esc(b.roast)], ['生産者', b.producer && esc(b.producer)], ['精製所', b.station && esc(b.station)],
    ].filter((r) => r[1]);
    return `<li class="card"><div class="c-body">${badges ? `<div class="badges">${badges}</div>` : ''}${chips ? `<div class="tps">${chips}</div>` : ''}` +
      `<p class="origin">${b.country ? `<span>${esc(b.country)}</span>` : ''}${b.region ? `<span>${esc(b.region)}</span>` : ''}</p>` +
      `<h3 class="c-title">${b.maker ? esc(b.maker) + (b.makerKind ? `<span class="kind">${esc(b.makerKind)}</span>` : '') : esc(b.name)}</h3>` +
      (b.maker ? `<p class="pname">${esc(b.name)}</p>` : '') +
      (b.notes?.length ? `<p class="notes">${b.notes.map((n, i) => `<span class="nt">${esc(n)}${i < b.notes.length - 1 ? '、' : ''}</span>`).join('')}</p>` : '') +
      (rows.length ? `<dl class="meta">${rows.map((r) => `<div><dt>${r[0]}</dt><dd>${r[1]}</dd></div>`).join('')}</dl>` : '<p class="thin">品種や精製の情報は、お店のページで見られます。</p>') +
      `</div><div class="c-foot"><div class="c-shop"><p class="shopname">${esc(shop)}</p></div><div class="c-buy"><div class="buy">${priceHTML(b)}</div><div class="acts">` +
      `<a class="go" href="${esc(b.url)}" target="_blank" rel="noopener noreferrer${b._ad ? ' sponsored' : ''}" aria-label="${esc(`${shop}のページで「${b.name}」を見る（新しいタブ）`)}">お店で見る${EXT}</a></div></div></div></li>`;
  };
  const cards = (list) => `<ul class="cards">\n${list.map(card).join('\n')}\n</ul>`;

  // 値段の幅。分かる豆が少ないときは、幅だけを出す
  const range = (nums) => {
    const a = nums.filter((n) => n != null).sort((x, y) => x - y);
    if (!a.length) return null;
    const mid = a.length % 2 ? a[(a.length - 1) / 2] : Math.round((a[a.length / 2 - 1] + a[a.length / 2]) / 2);
    return { text: a[0] === a[a.length - 1] ? yen(a[0]) : `${yen(a[0])}〜${yen(a[a.length - 1])}`, half: a.length >= MANY ? `（半分は${yen(mid)}以下）` : '' };
  };

  // 「この中から絞り込む」。押すと、サイト本体が条件を選んだ状態で開く。
  // 条件の組み合わせは数が多く、中身はサイト本体と同じなので、検索サイトにはたどらせない（nofollow）
  const facetHTML = (p, list) => {
    const [k0, own] = picks(p);
    const rows = p.facets.map((f) => {
      const k = f === 'also' ? 'taste' : f;
      const n = new Map();
      list.forEach((b) => FACETS[k].values(b).forEach((v) => { if (k !== k0 || !own.includes(v)) n.set(v, (n.get(v) || 0) + 1); }));
      const top = [...n].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]), 'ja')).slice(0, FACET_MAX);
      // 1つしか無い項目は、選んでも減らないので出さない
      if (!top.length || (n.size === 1 && top[0][1] === list.length)) return '';
      return `<div><dt>${f === 'also' ? '合わせて感じる風味' : FACETS[k].title}</dt><dd>${top.map(([v, c]) => `<a class="sg${k === 'taste' ? ` t-${v}` : ''}" rel="nofollow" href="${esc(appURL(p, { k, v }))}">` +
        `${k === 'taste' ? '<i aria-hidden="true"></i>' : ''}${esc(FACETS[k].show ? FACETS[k].show(v) : v)}<span class="n">${c}件</span></a>`).join('')}</dd></div>`;
    }).filter(Boolean);
    return rows.length ? `<section aria-labelledby="narrowTitle">\n<div class="sh"><h2 id="narrowTitle">この中から絞り込む</h2></div>\n<dl class="fcs">\n${rows.join('\n')}\n</dl>\n</section>` : '';
  };

  const urlOf = (p) => `${site.url}beans/${p.slug}/`;
  const h1Of = (p) => p.h1.join('');
  const parentOf = (p) => (p.parent ? PAGES.find((x) => x.slug === p.parent) : null);
  const lists = new Map(PAGES.map((p) => [p.slug, inOrder(p, beansOf(p))]));

  // くわしい分け方のページ（フルーティー → ベリー・桃…）への入口
  const insideHTML = (p) => {
    const kids = PAGES.filter((x) => x.parent === p.slug && lists.get(x.slug).length);
    if (!kids.length) return '';
    return `<section aria-labelledby="insideTitle">\n<div class="sh"><h2 id="insideTitle">近い果物から選ぶ</h2></div>\n<div class="tgrid">${kids.map((x) => {
      const t = TASTE[picks(x)[1][0]];
      return `<a class="tc t-${t.id}" href="../${x.slug}/"><span class="sw" aria-hidden="true"></span><span class="tl">${esc(t.short)}</span><span class="tn">${lists.get(x.slug).length}件</span><span class="te">${esc(t.eg)}</span></a>`;
    }).join('')}</div>\n</section>`;
  };

  const navHTML = (p) => `<nav class="entry" aria-labelledby="entryTitle">
<h2 id="entryTitle">ほかの味や産地も見る</h2>
<dl>
${GROUPS.map((g) => `<div><dt>${g}</dt><dd>${PAGES.filter((x) => x.group === g).map((x) => `<a href="../${x.slug}/"${x === p ? ' aria-current="page"' : ''}>${esc(x.label)}</a>`).join('')}</dd></div>`).join('\n')}
</dl>
</nav>`;

  const contact = String(data.contact || '').trim();
  const contactHTML = /^https?:\/\//i.test(contact)
    ? `<a class="shop-link" href="${esc(contact)}" target="_blank" rel="noopener noreferrer">${/^https:\/\/github\.com\/[^/]+\/[^/]+\/issues/i.test(contact) ? 'GitHub の Issues で連絡する' : 'お問い合わせフォームを開く'}${EXT}</a>`
    : /@/.test(contact) ? `メール：<a class="contact" href="mailto:${esc(contact.replace(/^mailto:/i, ''))}">${esc(contact.replace(/^mailto:/i, ''))}</a>`
      : `<a href="${TOP}">サイトのトップ</a>の下にある連絡先からどうぞ。`;
  const footHTML = `<footer class="foot">
<section>
<h2>珈琲しるべについて</h2>
<p>好きな味のスペシャルティコーヒー豆を、お店をまたいで探せるサイトです。産地・精製・風味などの事実と値段だけを載せていて、買うのはそれぞれのお店のサイトです。</p>
<p><a href="${TOP}">トップページで、味や予算から探す</a></p>
</section>
<section>
<h2>お問い合わせ・掲載の停止</h2>
<p>掲載の停止や情報の修正のご依頼、ご意見はこちらへどうぞ。</p>
<p>${contactHTML}</p>
<h2 class="next">外部送信について</h2>
<p>文字の表示に Google Fonts${site.ga ? '、サイトの使われ方を知るために Google アナリティクス' : ' '}を使っています。送られる情報・送り先・目的${site.ga ? 'と、止め方' : ''}は、<a href="${TOP}#external">外部送信について</a>にまとめています。</p>
</section>
</footer>`;

  const pageHTML = (p) => {
    const list = lists.get(p.slug);
    const n = list.length;
    const nShops = uniq(list.map((b) => b.shop)).length;
    const per = range(list.map((b) => b._per));
    const bag = range(list.map((b) => b.price));
    const url = urlOf(p);
    const title = `${p.title}｜${BRAND}`;
    // 値段には、いつ時点かも書く（検索結果には、検索サイトが前に読んだときの内容が出るため）
    const desc = !n ? `${p.name}は、いま在庫のあるものが載っていません。入荷すると、このページに並びます。`
      : p.sort === 'new' ? `${p.name}${n}件（${nShops}店）を、見つけた日ごとにまとめています。産地・精製・風味と値段を見くらべて、そのままお店のページへ。毎日更新。`
        : `${p.name}を、在庫のあるものだけ${n}件（${nShops}店）くらべられます。${per ? `100gあたり${per.text}（${mdOf(day)}時点）。` : ''}風味・産地・精製と値段を見て、そのままお店のページへ。毎日更新。`;
    const trail = [[BRAND, site.url, TOP], ...(parentOf(p) ? [[parentOf(p).label, urlOf(parentOf(p)), `../${p.parent}/`]] : []), [h1Of(p), url, null]];
    const ld = { '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: trail.map(([name, item], i) => ({ '@type': 'ListItem', position: i + 1, name, item })) };
    const tone = p.group === '味' && picks(p)[1].length === 1 ? ` t-${picks(p)[1][0]}` : '';
    const order = p.sort === 'price' ? '並びは、100gあたりが安い順です。' : p.sort === 'new' ? '' : '並びは、情報のそろった豆と新しい豆が先です。';
    const note = `価格・在庫は<time datetime="${esc(data.generatedAt)}">${clock}</time>時点のもので、送料は別です。最新の情報は各販売店でご確認ください。${order}` +
      (list.some((b) => b._ad) ? '「PR」は広告・アフィリエイトを含む掲載です（並び順には影響しません）。' : '');
    const days = p.sort === 'new' ? uniq(list.map((b) => b.firstSeen)) : [];
    const listHTML = !n ? '<div class="empty"><p class="empty-t">いまは、在庫のある豆が載っていません</p><p class="empty-s">入荷すると、ここに並びます。下のリンクから、ほかの味や産地も見られます。</p></div>'
      : days.length ? days.map((d) => { const g = list.filter((b) => b.firstSeen === d); return `<h3 class="day">${mdOf(d)}に載った豆<span class="n">${g.length}件</span></h3>\n${cards(g).replace(/<(\/?)h3/g, '<$1h4')}`; }).join('\n')
        : cards(list);
    const main = `<main>
<section class="hero${tone}">
<h1>${p.h1.map((x) => `<span class="ph">${esc(x)}</span>`).join('')}</h1>
${n ? `<p class="sub">${nShops}店でいま買える${n}件（<time datetime="${day}">${mdOf(day)}</time>更新）</p>` : ''}
<div class="intro">${p.intro.map((x) => `<p>${esc(x.replace('{shops}', Object.keys(shops).length))}</p>`).join('')}</div>
${per || bag ? `<dl class="facts">${per ? `<div><dt>100gあたり</dt><dd>${per.text} <span>${per.half}</span></dd></div>` : ''}${bag ? `<div><dt>1袋の値段</dt><dd>${bag.text}</dd></div>` : ''}</dl>` : ''}
</section>
${[insideHTML(p), n ? facetHTML(p, list) : ''].filter(Boolean).join('\n')}
<section class="results" aria-labelledby="listTitle">
<div class="sh"><h2 id="listTitle">${p.sort === 'new' ? '新しく載った豆' : '在庫のある豆'}<span class="n">${n}件</span></h2></div>
${n ? `<p class="rnote">${note}</p>` : ''}
${listHTML}
<p class="cta"><a class="btn primary" href="${esc(appURL(p))}">${p.sort === 'new' ? 'すべての豆を、新着順で見る' : '予算や品種も選んで、さらに絞り込む'}</a></p>
</section>
</main>`;
    const body = `<div class="app">
<header class="top"><a class="brand" href="${TOP}"><span class="logo" aria-hidden="true"></span><span class="wordmark">${BRAND}</span></a><a class="favbtn" href="${TOP}">豆を探す</a></header>
<nav class="crumb" aria-label="いまの場所"><ol>${trail.map(([name, , href]) => `<li>${href ? `<a href="${href}">${esc(name)}</a>` : `<span aria-current="page">${esc(name)}</span>`}</li>`).join('')}</ol></nav>
${main}
${navHTML(p)}
${footHTML}
</div>`;
    return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<!-- このページは scripts/pages.mjs が毎日作りなおします。直すときは、ここではなく scripts/pages-list.mjs（文章）か index.html（見た目）を直してください -->
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}">
${n ? `<link rel="canonical" href="${url}">` : '<meta name="robots" content="noindex">'}
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:type" content="website">
<meta property="og:url" content="${url}">
<meta property="og:site_name" content="${BRAND}">
<meta property="og:image" content="${esc(site.image)}">
<meta property="og:locale" content="ja_JP">
<meta name="twitter:card" content="summary_large_image">
<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>
${site.head}
<style>
${pickCSS(site.css, body)}${CSS}</style>
</head>
<body>
${body}
</body>
</html>
`;
  };

  /* ===== まとめ ===== */
  const files = {};
  // 中身が変わった日。集めた日時の表示だけが変わったときは、前の日付のままにする（サイトマップの日付が、いつも今日にならないように）
  const oldDays = new Map([...String(before['sitemap.xml'] || '').matchAll(/<loc>([^<]+)<\/loc><lastmod>([^<]+)<\/lastmod>/g)].map((m) => [m[1], m[2]]));
  const inside = (s) => (String(s || '').match(/<main>[\s\S]*<\/main>/) || [''])[0].replace(/<time[^>]*>[^<]*<\/time>/g, '');
  const pages = PAGES.map((p) => {
    const file = `beans/${p.slug}/index.html`;
    files[file] = pageHTML(p);
    const same = inside(files[file]) === inside(before[file]);
    return { slug: p.slug, label: p.label, file, url: urlOf(p), beans: lists.get(p.slug), lastmod: (same && oldDays.get(urlOf(p))) || day };
  });
  const listed = pages.filter((x) => x.beans.length);
  const entry = (loc, d) => `  <url><loc>${loc}</loc><lastmod>${d}</lastmod></url>`;
  files['sitemap.xml'] = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${[entry(site.url, listed.map((x) => x.lastmod).sort().pop() || day), ...listed.map((x) => entry(x.url, x.lastmod))].join('\n')}
</urlset>
`;
  // まだページが無いが、豆が5件以上ある産地（ページを足す目安）
  const count = new Map();
  beans.forEach((b) => { if (b.country) count.set(b.country, (count.get(b.country) || 0) + 1); });
  const more = [...count].filter(([c, n]) => n >= 5 && !PAGES.some((p) => p.pick.country === c)).map(([c, n]) => `${c}（${n}件）`);
  return { files, pages, more };
}

async function main() {
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const DATA = process.env.DATA_DIR || path.join(ROOT, 'data');
  const OUT = process.env.PAGES_DIR || ROOT; // テストでは、別のフォルダに書く
  const old = async (f) => { try { return await readFile(path.join(OUT, f), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } };
  const before = { 'sitemap.xml': await old('sitemap.xml') };
  for (const p of PAGES) before[`beans/${p.slug}/index.html`] = await old(`beans/${p.slug}/index.html`);
  // 全部できあがってから書く（途中で失敗したときに、新旧がまざらないように）
  const { files, pages, more } = buildPages({ html: await readFile(path.join(ROOT, 'index.html'), 'utf8'), data: await readJSON(path.join(DATA, 'beans.json')), before });
  for (const [f, text] of Object.entries(files)) {
    if (f.includes('/')) await mkdir(path.join(OUT, path.dirname(f)), { recursive: true });
    await writeFile(path.join(OUT, f), text, 'utf8');
  }
  const empty = pages.filter((x) => !x.beans.length).map((x) => x.label);
  const lines = [`入口のページを作りなおしました: ${pages.length}ページ（${pages.map((x) => `${x.label} ${x.beans.length}`).join('、')}）`];
  if (empty.length) lines.push(`豆が無いので、検索結果に出さない指定にしたページ: ${empty.join('、')}`);
  if (more.length) lines.push(`ページを足せそうな産地（5件以上）: ${more.join('、')}`);
  lines.forEach((l) => console.log(l));
  await stepSummary(`\n### 入口のページ\n${lines.map((l) => `- ${l}`).join('\n')}`);
}

// テストから読みこまれたときは動かさない
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch((e) => {
    console.error(`入口のページを作れませんでした: ${e.message}`);
    process.exitCode = 1;
  });
}
