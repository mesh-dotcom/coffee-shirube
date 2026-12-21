// 豆の販売情報DB：毎日の点検（scripts/health.mjs から使う）
// 点検の結果は Issue（誰でも見られる）に出るので、件数と失敗の種類だけを書き、価格や商品名は書かない
import { existsSync } from 'node:fs';
import { readDay, fileOf } from './store.mjs';
import { dbGate } from './observe.mjs';

const jstDate = (iso) => new Date(Date.parse(iso) + 9 * 3600e3).toISOString().slice(0, 10);
const STEP_JA = { success: '成功', failure: '失敗', skipped: '飛ばした', cancelled: '取り消し', '': '—' };

/**
 * @param dir    DB のフォルダ（Actions では .db-store）
 * @param steps  「取りこみ/記録/保存」の結果（collect.yml の DB_STEPS。例: success/success/success）
 * @param beans  その回の data/beans.json
 * @param conf   その回の data/shops.json
 */
export async function checkDb({ dir, steps = '', beans, conf }) {
  const problems = [];
  const notes = [];
  const [checkout = '', rec = '', save = ''] = String(steps).split('/');
  if (![checkout, rec, save].every((s) => s === 'success')) {
    problems.push(`豆の販売情報DB: 取りこみ ${STEP_JA[checkout] ?? checkout}・記録 ${STEP_JA[rec] ?? rec}・保存 ${STEP_JA[save] ?? save}（成功していない手順のログを見てください）`);
  }
  // よくある原因（鍵の登録漏れなど）を、手順書の場所と一緒に知らせる
  if (checkout === 'failure') {
    problems.push('豆の販売情報DB: 非公開リポジトリを取りこめませんでした。非公開リポジトリの Settings → Deploy keys に鍵があるか、Secrets の DB_DEPLOY_KEY がその鍵の秘密鍵か、Variables の DB_REPO の名前が合っているかを確かめてください（docs/database.md の「保存先の設定」）');
  }
  if (save === 'failure') {
    problems.push('豆の販売情報DB: 保存できませんでした。Deploy keys の鍵に書きこみの許可（Allow write access）があるかを確かめてください。ほかの実行と重なっただけなら、次の実行で保存されます');
  }
  if (!beans?.generatedAt) return { problems, notes };
  const day = jstDate(beans.generatedAt);
  if (!existsSync(fileOf(dir, 'runs', day))) {
    problems.push(`豆の販売情報DB: ${day} の観測ログがありません`);
    return { problems, notes };
  }
  const d = await readDay(dir, day);
  const published = new Set(d.items.filter((r) => r.published).map((r) => r.key));
  const shops = new Map((conf.shops || []).map((s) => [s.id, s]));
  const failed = new Set((beans.errors || []).map((e) => e.shop));
  // サイトに載せた豆（その日に確かめたもの）のうち、DB に入れてよい店の分は、観測にも入っているはず
  const expected = (beans.beans || []).filter((b) => b.checkedAt === day && !failed.has(b.shop) && dbGate(shops.get(b.shop)).ok);
  const missing = expected.filter((b) => !published.has(b.id)).length;
  if (missing) problems.push(`豆の販売情報DB: サイトに載せた豆 ${expected.length}件のうち ${missing}件が、${day} の観測に入っていません`);
  const n = (st) => d.shops.filter((s) => s.status === st).length;
  notes.push(`${day}: 記録 ${n('ok')}店・豆 ${d.items.length}件（在庫あり ${d.items.filter((r) => r.inStock).length}件・サイトに載せた ${published.size}件）／ 取得できなかった店 ${n('error')}店 ／ 対象外 ${n('excluded')}店`);
  const kinds = new Map();
  for (const s of d.shops.filter((x) => x.status === 'error')) kinds.set(s.error?.kind || 'other', (kinds.get(s.error?.kind || 'other') || 0) + 1);
  if (kinds.size) notes.push(`取得できなかった理由: ${[...kinds].map(([k, c]) => `${k} ${c}店`).join('・')}`);
  return { problems, notes };
}
