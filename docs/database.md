# 豆の販売情報データベース（DB）

`data/beans.json` は毎日上書きされるので、価格や品ぞろえの履歴が残りません。そこで、毎日の「豆データの収集」で読んだ内容を **観測** として積み上げる、分析用のデータベースを別に持ちます。使い道は3つです。

1. **値付けシート**：産地・精製・焙煎度・容量ごとに、100g あたりの小売価格の相場（中央値・ばらつき）を出す
2. **市場分析**：値上げ・値下げ、新入荷・在庫切れ・終売、産地や精製の構成の変化を、月ごとに見る
3. **コーヒー店のコンサル**：ある店の価格の位置と品ぞろえを、市場と比べる

DB はサイトの見た目や機能を変えません。保存先を設定しなければ、今まで通りサイトだけが動きます。

## しくみ

```
毎日の「豆データの収集」（.github/workflows/collect.yml）
  1. collect.mjs …… サイト用の data/beans.json を作る（今まで通り）
                    同じ実行で読んだ一覧とキャッシュから「観測」を作り、Actions の一時フォルダに書く
  2. save-data.sh … data/ だけを公開リポジトリに保存（今まで通り）
  3. 非公開リポジトリを .db-store/ に取りこむ（.gitignore 済み）
  4. db.mjs record … 観測を、その日の観測ログに追記する
  5. db.mjs build … 観測ログから表を作りなおす
  6. save-db.sh …… 非公開リポジトリに push する
  7. health.mjs …… DB の点検も足す（Issue には件数と失敗の種類だけ）
```

- **お店へのアクセスは増やしません。** サイト用に取得した一覧（Shopify の `products.json` など。在庫切れの商品も入っています）と、読み取り済みのキャッシュだけを使います。サイトが読まなかった商品（在庫切れなど）は、手元にある一覧の情報だけで、通信なしのルール読み取りをします。読み取りの上限 `MAX_NEW_EXTRACTIONS` も Claude API も使いません。DB を使っても使わなくても、サイトに出す `data/beans.json`・`data/cache.json`・お店へのリクエストが同じになることを、テストで確かめています。
- **観測は広く、公開は絞ります。**

| | サイト | DB |
|---|---|---|
| 在庫切れ・ブレンド | 載せない | 記録する |
| 容量違い・挽き方違い | 最小容量の代表価格だけ | バリエーションすべて（容量・価格・在庫・セール前の価格・挽き方） |
| 器具・ドリップバッグ・セット・定期便・生豆 | 載せない | 記録しない |
| 商品ページが noindex | 載せない | 記録しない |
| 規約で情報の商業利用を禁止しているお店、規約が未確認・保留のお店、止めたお店 | 規約しだい | 豆は記録しない。店の行に「対象外」と理由だけ |

- **DB に入れるお店**は、利用規約で「自動収集の禁止なし」かつ「情報の商業利用の禁止なし」のお店か、掲載の許諾をもらったお店です。毎回その日の `data/shops.json` で判定するので、許諾を記録した日から記録が始まります。観測ごとに、その日の規約の状態（自動収集・商業利用・許諾・目で確認済みか・確認日）を残します。
- **残すのは事実の項目だけ**です。説明文・タグ・写真・ページ本文は残しません。
- **日付は日本時間**です（`scripts/lib.mjs` の `today()`）。

## 保存先の設定（はじめに1回）

DB は、公開リポジトリとは別の **非公開リポジトリ** に置きます。公開リポジトリにコミットしたものは誰でも見られ、GitHub Pages でサイトの URL からも取れてしまうためです。

### 1. 非公開リポジトリを作る

1. GitHub の右上の **＋** → **New repository**
2. Repository name に `coffee-shirube-db` と入れる
3. **Private** を選ぶ
4. **Add a README file** にチェックを入れる（空のリポジトリだと取りこめません）
5. **Create repository**

### 2. 書きこみ用の鍵（デプロイキー）を作って登録する

デプロイキーは、1つのリポジトリにだけ書きこめる鍵で、期限切れがありません（fine-grained token はふつう期限を付けて作るので、切れると毎日の記録が止まります）。**鍵の中身は、チャット・Issue・メールに貼らないでください。** 画面に出さず、クリップボード経由で GitHub に貼ります。

Windows の PowerShell で、次を1行ずつ実行します。

最初に、鍵を入れる `.ssh` フォルダを作ります（初めて使う PC には無く、無いと次の手順が「No such file or directory」で失敗します。すでにあっても、そのまま実行して大丈夫です）。

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.ssh"
```

1. 鍵を作る（パスフレーズを聞かれたら、何も入れずに Enter を2回）

   ```powershell
   ssh-keygen -t ed25519 -C "coffee-shirube-db" -f "$env:USERPROFILE\.ssh\coffee-shirube-db"
   ```

2. 公開鍵をクリップボードに入れる

   ```powershell
   Get-Content "$env:USERPROFILE\.ssh\coffee-shirube-db.pub" | Set-Clipboard
   ```

3. 非公開リポジトリ（`coffee-shirube-db`）→ **Settings** → **Deploy keys** → **Add deploy key**
   - Title：`coffee-shirube の毎日の収集`
   - Key：貼りつける（Ctrl + V）。先頭が `ssh-ed25519` なら公開鍵です（`-----BEGIN` で始まっていたら秘密鍵なので、貼らずにやりなおします）
   - **Allow write access** にチェック
   - **Add key**（パスワードやパスキーの確認が出たら、それも済ませます）
   - **Deploy keys の一覧に鍵が1つ出て、「Read/write」と書かれていることを確かめます。** 出ていなければ登録できていません。もう一度 **Add deploy key** からやりなおします（登録できていないと、毎日の実行が「Could not read from remote repository」で失敗します）
4. 秘密鍵をクリップボードに入れる

   ```powershell
   Get-Content "$env:USERPROFILE\.ssh\coffee-shirube-db" -Raw | Set-Clipboard
   ```

5. 公開リポジトリ（`coffee-shirube`）→ **Settings** → **Secrets and variables** → **Actions** → **Secrets** タブ → **New repository secret**
   - Name：`DB_DEPLOY_KEY`
   - Secret：貼りつける
   - **Add secret**
6. クリップボードを空にする（Win + V のクリップボードの履歴を使っているなら、履歴からも秘密鍵を消します）

   ```powershell
   Set-Clipboard -Value " "
   ```

   手元の鍵ファイルは、まだ消しません。「4. 動くか確かめる」で成功してから消します（うまくいかなかったときに、登録をやりなおせるように）。

### 3. 保存先の名前を登録する

公開リポジトリ → **Settings** → **Secrets and variables** → **Actions** → **Variables** タブ → **New repository variable**

- Name：`DB_REPO`
- Value：`mesh-dotcom/coffee-shirube-db`（「アカウント名/リポジトリ名」）

### 4. 動くか確かめる

**Actions** → **豆データの収集** → **Run workflow**（手で動かすと、その日のお店へのアクセスが1回分増えます）。終わったら、実行結果のまとめに「豆の販売情報DB」の行（記録した店と豆の数）が出て、非公開リポジトリに `runs/`・`shops/`・`items/`・`tables/`・`exports/` ができます。

成功したら、手元の鍵ファイルを消します（鍵は GitHub の Secrets にだけあれば足ります）。

```powershell
Remove-Item "$env:USERPROFILE\.ssh\coffee-shirube-db", "$env:USERPROFILE\.ssh\coffee-shirube-db.pub"
```

失敗して、注記に「Could not read from remote repository」と出たときは、次を順に確かめます。

- 非公開リポジトリの **Deploy keys** に鍵が出ているか（出ていなければ「2.」の3からやりなおす）
- 公開リポジトリの Secrets の `DB_DEPLOY_KEY` が、その鍵の **秘密鍵** か（公開鍵を入れていないか）
- Variables の `DB_REPO` が `mesh-dotcom/coffee-shirube-db` か

保存先が未設定のあいだは、DB の手順を飛ばして警告だけを出し、サイトの更新は続けます。設定したあとに記録や保存が失敗したら、点検が「問題あり」になり、「自動チェック」の Issue で知らせます（よくある原因も一緒に書きます）。

### 5. 過去のデータを入れる（手元で1回だけ）

git の履歴にある `data/beans.json`（2026-11-21 から）を、観測ログにします。次の「手元で使う」の準備のあとで実行します。

手元の履歴が古いと最近の日が入らないので、先に公開リポジトリのフォルダを最新にします。

```powershell
git pull
```

```powershell
npm run db:backfill
```

- その日のうち最後のコミットの `data/beans.json` から、その日に確かめた豆だけを使います。規約は、同じコミットの `data/shops.json`（その時点の状態）で判定します。
- `data/beans.json` には、サイトに載せた豆と最小容量の価格しかありません。行に「サイト表示分だけ・最小容量の価格だけ」の印（`backfill`）を付けます。
- 当時の誤りは、いまの知識で外します。いまのルールで「豆ではない」商品は入れず、いまブレンドと分かっている豆はブレンドとして入れます。円ではなくドルで受け取っていた日（11月22・23日の GLITCH と ONIBUS）の価格は空にします。
- すでに記録がある日と、今日の分は書きません。

終わったら、非公開リポジトリに保存します。

```powershell
git -C $env:DB_DIR add -A
```

```powershell
git -C $env:DB_DIR commit -m "過去のデータを追加"
```

```powershell
git -C $env:DB_DIR push
```

## 鍵の入れかえ（権限の更新）

鍵が漏れたかもしれないとき、または1年に1度くらい、入れかえます。

1. 上の「2.」の手順で新しい鍵を作り、デプロイキーに追加する（名前は `…（2027年）` のように変える）
2. 公開リポジトリの Secrets の `DB_DEPLOY_KEY` を開き、**Update secret** で新しい秘密鍵に置きかえる
3. 「豆データの収集」を **Run workflow** して、DB の保存まで成功するのを確かめる
4. 非公開リポジトリの **Deploy keys** から、古い鍵を **Delete** する

DB への記録を止めたいときは、Variables の `DB_REPO` を消します（Secrets の鍵も消すと確実です）。

## 手元で使う（Windows）

1. 非公開リポジトリを、OneDrive の外に取りこむ（GitHub へのログインをブラウザで求められます）

   ```powershell
   git clone https://github.com/mesh-dotcom/coffee-shirube-db.git "$env:USERPROFILE\coffee-shirube-db"
   ```

2. 公開リポジトリのフォルダで PowerShell を開き、DB の場所を指定する（PowerShell を開くたびに必要です）

   ```powershell
   $env:DB_DIR = "$env:USERPROFILE\coffee-shirube-db"
   ```

3. コミットに付ける名前を、公開リポジトリと同じにする（初めの1回だけ。しないと、手元から保存するときに「Author identity unknown」で止まります）

   ```powershell
   git -C $env:DB_DIR config user.name (git config user.name)
   ```

   ```powershell
   git -C $env:DB_DIR config user.email (git config user.email)
   ```

4. 最新にする

   ```powershell
   git -C $env:DB_DIR pull
   ```

| コマンド | すること |
|---|---|
| `npm run db:build` | 観測ログから表を作りなおす（Actions が毎日やっているので、ふだんは pull だけで足ります。辞書を直したときに使います） |
| `npm run db:report -- --shop glitch` | 店別の比較レポート（Markdown と CSV）。店ID は `data/shops.json` の id |
| `npm run db:compare -- --file 価格表.csv` | 手持ちの価格表を市場と比べる |
| `npm run db:forget -- --shop 店ID` | 掲載停止や削除の依頼があった店のデータを、観測ログから消す（実行前に確認を出します） |
| `npm run db:backfill` | 過去のデータを入れる（1回だけ） |

- `db:report` と `db:compare` の結果は、どのリポジトリにも入らない作業フォルダ（既定は `C:\Users\あなた\coffee-shirube-work`）に書きます。`--out フォルダ` で変えられます。git のリポジトリの中は指定できません。
- `db:compare` の入力は、見出しが「商品名・国・精製・焙煎度・容量g・税込価格」の CSV です（英語の `name,country,process,roast,grams,price` でも読めます）。Excel の「CSV（コンマ区切り）」（Shift_JIS）でも「CSV UTF-8」でも読めます。入力ファイルも、リポジトリの外に置いてください。結果には、比べた区分（相場がある、いちばん細かい区分）・中央値・四分位・中央値との差・区分の中での位置が出ます。

## Excel で開く

`exports/` の CSV は、日本語の見出し・BOM 付きの UTF-8 なので、ダブルクリックで文字化けせずに開けます。

| 場所 | 中身 |
|---|---|
| `exports/市場/` | 店が特定されない集計（3店以上いる区分だけ）。値付けシート用の相場、価格の分布・変化、品ぞろえの動き・構成、棚にあった日数 |
| `exports/店別/` | 店ごとの価格の位置・品ぞろえの偏り・棚にあった日数・データの質 |
| `exports/整えた表/` | 店・豆・価格の履歴 |
| `exports/観測/年-月/日付.csv` | 日ごとの観測（バリエーションごとに1行） |
| `exports/列の説明.csv` | すべての表の列の説明 |

**Power Query で観測をまとめて読む**

1. Excel で **データ** → **データの取得** → **ファイルから** → **フォルダーから**
2. `C:\Users\あなた\coffee-shirube-db\exports\観測` を選ぶ（月ごとのフォルダもまとめて読みます）
3. **結合** → **データの結合と変換**
4. 例のファイルはそのまま **OK** → 型を確かめて **閉じて読み込む**

毎日 `git -C $env:DB_DIR pull` したあと、**データ** → **すべて更新** で新しい日が足されます。

## DuckDB で分析する（任意）

[DuckDB](https://duckdb.org/) を入れると、観測ログ（gzip の JSON Lines）や表を SQL で直接読めます。このリポジトリの依存パッケージではありません。DB のフォルダで `duckdb` を起動して使います。

```sql
-- 日ごと・店ごとの記録件数
SELECT date, shop, count(*) AS beans
FROM read_json_auto('items/*.jsonl.gz', format = 'newline_delimited', union_by_name = true)
GROUP BY ALL ORDER BY date, shop;

-- 直近30日の、国ごとの 100g あたり価格の中央値（〜150g・豆のまま・在庫あり・3店以上）
WITH v AS (
  SELECT date, shop, key, country, unnest(variants, recursive := true)
  FROM read_json_auto('items/*.jsonl.gz', format = 'newline_delimited', union_by_name = true)
)
SELECT country, count(DISTINCT shop) AS shops, count(DISTINCT key) AS beans, round(median(price * 100.0 / grams)) AS yen_per_100g
FROM v
WHERE available AND grams BETWEEN 1 AND 150 AND coalesce(grind, 'whole') <> 'ground' AND date >= current_date - 30
GROUP BY country HAVING count(DISTINCT shop) >= 3 ORDER BY yen_per_100g;

-- 値付けシート用の相場（作りなおした表をそのまま）
SELECT level, band, country, process, roast, shops, beans, median, q1, q3
FROM 'tables/market/pricing_sheet.csv' WHERE country = 'エチオピア';
```

## データの形

### 観測ログ（過去の日は書きかえない）

| 場所 | 1行の中身 |
|---|---|
| `runs/日付.json` | 実行の記録の配列。日時・コードのコミット・`RULES_VERSION`・読み取りの版（`EXTRACTOR`）・1店だけの実行か・所要時間・スキーマの版。同じ日に何回走っても追記します |
| `shops/日付.jsonl.gz` | 店ごとの取得結果。`status`（ok・error・excluded）、失敗の種類（`error.kind`：busy・server・timeout・robots・noindex・currency など）、対象外の理由、一覧の件数・記録した豆・在庫あり・サイトに載せた件数、その日の規約の状態（`terms`） |
| `items/日付.jsonl.gz` | 豆ごとの観測。商品キー（サイトの豆の id と同じ）・店・URL・Shopify の商品ID・公開日時、名前と事実の項目（国・地域・農園など・生産者・精製所・品種・精製・精製の補足・標高・焙煎度・風味）、シングルオリジンか・デカフェか、読み取りの方法（site・cache・offline・prev・backfill）と版、読めた項目の数、商品ページを確かめたことがあるか、サイトに載せたか、在庫があるか、バリエーションの配列（ID・名前・容量g・価格・セール前の価格・在庫・挽き方） |

- 行ごとにスキーマの版（`v`）を持ちます。項目が増えても、古い行はそのまま読めます。
- 同じ日の再実行や1店だけの実行では、その日のファイルのうち、その回に扱った店の分だけを置きかえます。ただし、先に成功した記録を、あとの失敗で消しません（失敗したことは `runs` に残ります）。
- 取得に失敗した店は、豆の行を書きません（サイトの「7日間の引き継ぎ」は DB にはありません）。

### 表（毎回作りなおす）

`tables/` は英語の列名（DuckDB やプログラム向け）、`exports/` は同じ中身の Excel 向けです。列の説明は `exports/列の説明.csv` にあります。

| 表 | 中身 |
|---|---|
| `clean/shops` | 店ごとに1行。最初と最後に取得できた日、規約の状態の履歴 |
| `clean/beans` | 豆（と属性の版）ごとに1行。初めて見た日・最後に在庫があった日・在庫切れになった日・一覧から消えた日、そろえた属性（国・地域区分・品種・精製の区分・焙煎度の段階・風味の分類・標高の数値・収穫年） |
| `clean/price_history` | バリエーションごとに、価格・セール前の価格・在庫が同じだった期間（開始日・終了日） |
| `market/price_dist_monthly` | 月×区分（容量帯・シングル/ブレンド・国・精製・焙煎度）ごとの 100g あたり価格の分布 |
| `market/price_changes_monthly` | 同じ商品・同じ容量で比べた値上げ・値下げ・セールの件数と、変化率の中央値 |
| `market/assortment_monthly` | 新入荷・再入荷・在庫切れ・一覧から消えた件数 |
| `market/assortment_mix_monthly` | 在庫があった豆の、国・精製などの構成比 |
| `market/shelf_days_summary` | 入荷から在庫切れ・終売までの日数（売れ行きの目安） |
| `market/pricing_sheet` | 値付けシート用の相場（直近90日） |
| `shops/shop_price_position` | 店ごとの価格の位置（同じ区分の市場中央値との差・順位） |
| `shops/shop_assortment_mix` | 店ごとの品ぞろえの偏り（値が読めた豆の中で比べる。読めなかった割合は「不明」の行） |
| `shops/shelf_days` | 豆ごとの、在庫があった期間（7日より短い在庫切れは区切らない） |
| `shops/data_quality_daily` | 日・店ごとの取得結果、項目が読めた割合、容量が分かった割合 |

`market/` は **店が特定されない集計** で、3店以上いる区分だけを出します（2店以下の値は「その他」にまとめるか、出しません）。`clean/`・`shops/`・`exports/観測` は店が分かるので、外に出さないでください。将来サイトに集計を出すときは、`market/` から選びます。

### 決まりごと

- **100g あたりの価格**は、在庫がある「豆のまま（か書かれていない）」バリエーションの価格 ÷ 容量 × 100 です。容量で値段が大きく変わるので、比べるのは同じ容量帯（〜150g／151〜300g／301〜600g／601g〜）の中だけです。
- **1つの豆は1回だけ数えます。** 月（または直近90日）ごとに、その豆のその容量帯の価格の中央値を1つの値とします。長く並んでいる豆が重くならないようにするためです。
- **値付けシート**は、細かい区分（国×精製×焙煎度）で3店に満たなければ、国×精製 → 国 → 精製 → 焙煎度 → 容量帯だけ、と粗くした値を出します。`db:compare` も、相場があるいちばん細かい区分で比べます。
- **一覧から消えた（終売の目安）**は、その店を取得できた日に3回続けて一覧に無かったときだけ判定し、最初に無かった日を記録します。取得に失敗した日は数えません。
- **新入荷**は、その店の記録を始めた日より後に、初めて在庫ありで現れた豆です。Shopify の公開日時が記録の開始より前なら、前からあった豆として「再入荷」にします。同じ URL で別のロット（国・収穫年が変わった、または同じ版の読み取りで農園・品種・精製が変わった）になったときも、属性の版を上げて新入荷に数えます。ロットの判定は目安です。
- **バックフィルの日**は、サイトに載らなくなった豆を「在庫切れ」とみなし、「一覧から消えた」の判定には使いません。バックフィルから推定した在庫の期間には「目安」の印を付け、棚にあった日数の市場の集計には入れません。
- **棚にあった日数**は、在庫ありになった日から、在庫切れ・一覧から消えた・別のロットに変わった日までです。在庫切れが7日より短いうちに同じロットのまま戻ったときは、一時的な品切れとみなして区切らずに続けます（何回はさんだかは「途中の在庫切れ」の列にあります）。在庫切れになって7日たっていない期間は、また戻るかもしれないので「終わりが決まっていない」とし、中央値には入れません。
- **品ぞろえの偏り**（`shop_assortment_mix`）は、値が読めた豆の中で、店と市場の構成比を比べます。焙煎度を書かないお店などで「不明」が多いだけの差を、偏りと取り違えないためです。読めなかった豆の割合は「不明」の行に出します。
- **表記をそろえる辞書と区分**は `scripts/db/normalize.mjs` にあります。直して `npm run db:build` をやりなおせば、過去の分にも効きます（日ごとの観測の CSV は、`NORMALIZE_VERSION` を上げると作りなおされます）。ただし、説明文から項目を拾う「読み取り」そのものは、説明文を残していないので、過去の分をやりなおせません。

## 分析するときの注意

- **店の数と地域の偏り**：市場は DB に記録している店だけです（はじめは9店。東京の店が多く、地方や大手チェーンは入っていません）。「日本の市場」ではなく「このサイトが見ているスペシャルティの店の中」の数字として読んでください。店数が少ない区分は、1店の値付けで大きく動きます。
- **容量帯**：100g あたりの価格は、大きい袋ほど安くなります。容量帯をまたいで比べないでください。
- **同じ商品どうしで比べる**：月ごとの中央値の上下には、品ぞろえの入れかわり（高い豆が入った・安い豆が売り切れた）も含まれます。値上げ・値下げは `price_changes_monthly`（同じ商品・同じ容量で比べた表）で見てください。
- **セール**：セール前の価格（`compare_at`）がある値下げは「セール開始」として、値下げとは分けて数えます。
- **読み取りの方法**：`offline`（在庫切れなどで、一覧の情報だけで読んだ）の行は、商品ページの仕様欄を見ていないので、項目が少なめです。豆の表では、同じ版の中でいちばんよく読めた観測の属性を使います。
- **価格は税込**として扱っています（日本の Shopify のお店はふつう税込表示です）。送料は入っていません。
- **2026年11月のはじめ**は、過去のサイトのデータ（載せた豆と最小容量の価格だけ）から作ったバックフィルです。在庫切れ・ブレンド・ほかの容量は分かりません。

## データの消し方（掲載停止・削除の依頼があったとき）

1. サイトからも外す：Actions の「お店の管理」→「お店を止める」（DB にも、それ以降は記録されません）
2. 観測ログから消す（件数を見せて確認を取ってから消し、表も作りなおします）

   ```powershell
   npm run db:forget -- --shop 店ID
   ```

3. 非公開リポジトリに保存する

   ```powershell
   git -C $env:DB_DIR add -A
   ```

   ```powershell
   git -C $env:DB_DIR commit -m "依頼により店のデータを削除"
   ```

   ```powershell
   git -C $env:DB_DIR push
   ```

4. git の履歴からも消すとき：履歴を1つのコミットに作りなおして、上書きで送ります。**履歴がすべて消えて、元に戻せません。** ほかの場所に取りこんだコピーがあれば、それも消してください。

   ```powershell
   git -C $env:DB_DIR checkout --orphan rewritten
   ```

   ```powershell
   git -C $env:DB_DIR commit -m "履歴を作りなおし（削除の依頼に対応）"
   ```

   ```powershell
   git -C $env:DB_DIR branch -D main
   ```

   ```powershell
   git -C $env:DB_DIR branch -m main
   ```

   ```powershell
   git -C $env:DB_DIR push --force origin main
   ```

公開リポジトリの Actions のログ・実行結果のまとめ・Issue には、件数と失敗の種類しか出していないので、消す必要はありません。

## お店が100店に増えたとき（容量の見込み）

| | 10店 | 100店 |
|---|---|---|
| 1日に記録する豆 | 約200〜400件 | 約2,000〜4,000件 |
| 観測ログ（gzip） | 1日 約30KB・1年 約10MB | 1日 約300KB・1年 約100MB |
| 日ごとの観測の CSV（exports/観測） | 1日 約150KB・1年 約50MB | 1日 約1.5MB・1年 約500MB |
| 表（tables・exports の表） | 数MB | 数十MB |
| 表を作りなおす時間 | 数秒 | 1年分で1分前後 |

GitHub のリポジトリは 1GB 以下が目安です（1ファイルは100MBまで）。100店に近づいたら、次の順で軽くします。

1. **日ごとの観測の CSV を Actions で作らない**：公開リポジトリの Variables に `DB_EXPORT_DAILY` = `0` を足します。CSV は、手元で `npm run db:build` したときだけ作られます（このとき、非公開リポジトリには commit しないでください）。
2. **古い年の観測ログを、別の非公開リポジトリに移す**：年ごとに `items/`・`shops/`・`runs/` を「coffee-shirube-db-2027」のような保管用のリポジトリに移し、表は手元で両方を読んで作ります（そのときは `scripts/db/store.mjs` の読みこむ場所を足します）。
3. それでも重ければ、観測ログを「変化があった行だけ」の形に切りかえます（スキーマの版を上げて、古い行も読めるようにします）。

## 費用

かかりません。非公開リポジトリは無料で作れ、DB の手順は公開リポジトリの Actions（無料）の中で動きます。毎日の実行が30秒ほど長くなります。
