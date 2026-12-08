// 豆の販売情報DB：CSV の読み書き（依存パッケージなし）
//   tables/  … 英語の列名・UTF-8（DuckDB やプログラム向け）。複数の値は「|」でつなぐ
//   exports/ … 日本語の見出し・BOM 付き UTF-8・改行 CRLF（Windows の Excel でそのまま開ける）。複数の値は「、」でつなぐ

/**
 * @param rows    行（オブジェクト）の配列
 * @param cols    列の定義 [{ key, ja }]
 * @param excel   true なら Excel 向け（日本語の見出し・BOM・CRLF・はい/いいえ・数式に見える文字列の無害化）
 */
export function toCSV(rows, cols, { excel = false } = {}) {
  const cell = (v) => {
    if (v == null || (typeof v === 'number' && !Number.isFinite(v))) return '';
    let s;
    if (typeof v === 'boolean') s = excel ? (v ? 'はい' : 'いいえ') : (v ? 'true' : 'false');
    else if (Array.isArray(v)) s = v.join(excel ? '、' : '|');
    else s = String(v);
    // Excel が数式として読まないように（=・+・-・@ で始まる文字列。数値は対象外）
    if (excel && typeof v !== 'number' && /^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const eol = excel ? '\r\n' : '\n';
  const lines = [cols.map((c) => cell(excel ? c.ja : c.key)).join(','), ...rows.map((r) => cols.map((c) => cell(r[c.key])).join(','))];
  return (excel ? '﻿' : '') + lines.join(eol) + eol;
}

// RFC 4180 の CSV を読む（引用符・改行を含むセル、CRLF に対応）。1行目は見出し
export function parseCSV(text) {
  const s = String(text).replace(/^﻿/, '');
  const rows = [];
  let row = [];
  let cell = '';
  let q = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === '"') {
        if (s[i + 1] === '"') { cell += '"'; i++; } else q = false;
      } else cell += ch;
    } else if (ch === '"' && cell === '') q = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
    } else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); if (row.some((c) => c !== '')) rows.push(row); }
  const [head = [], ...body] = rows;
  const keys = head.map((h) => h.trim());
  return body.map((r) => Object.fromEntries(keys.map((k, i) => [k, (r[i] ?? '').trim()])));
}

// Excel で保存した CSV の文字コードを見分ける（BOM 付き UTF-8 / UTF-8 / Shift_JIS）
export function decodeText(buf) {
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.subarray(3).toString('utf8');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder('shift_jis').decode(buf);
  }
}
