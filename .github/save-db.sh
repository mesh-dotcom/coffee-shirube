#!/usr/bin/env bash
# 豆の販売情報DB（非公開リポジトリを取りこんだフォルダ）の変更をコミットして送る。
# 中身（価格など）はログに出さない（公開リポジトリの Actions のログは誰でも見られるため）。ほかの実行と重なったら、取りこんでからやりなおす。
# 使い方: bash .github/save-db.sh フォルダ [コミットの見出し]
set -euo pipefail
dir="${1:?DB のフォルダを指定してください}"
message="${2:-観測を記録}"
cd "$dir"
git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
git add -A
if git diff --cached --quiet; then
  echo "DB に変更はありませんでした"
  exit 0
fi
echo "DB の変更: $(git diff --cached --name-only | wc -l | tr -d ' ')ファイル"
git commit -q -m "${message} $(date -u +%Y-%m-%dT%H:%MZ)"
branch="$(git rev-parse --abbrev-ref HEAD)"
for attempt in 1 2 3; do
  git fetch -q origin "${branch}"
  if ! git rebase -q "origin/${branch}" >/dev/null 2>&1; then
    git rebase --abort >/dev/null 2>&1 || true
    echo "::error::DB の保存で、ほかの変更と重なりました。もう一度実行してください"
    exit 1
  fi
  if git push -q origin "HEAD:${branch}"; then
    echo "DB を保存しました"
    exit 0
  fi
  echo "ほかの変更と重なったので、やりなおします（${attempt}回目）"
  sleep 5
done
echo "::error::DB を保存できませんでした"
exit 1
