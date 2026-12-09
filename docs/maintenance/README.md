# v12-mod 保守作業（v12-mod-maintain）

このディレクトリが保守作業の正本。作業を始める前に、この README、[進捗と残件](status.md)、[オーナーの判断の記録](decisions.md)、[ゲートの穴埋めの計画](gap-audit.md) の順に読む。
この README には変わりにくいこと（目的、決まり、手順、文書の地図）だけを書く。今どこにいて何が残っているかは [status.md](status.md) に書く。

## 目的と範囲

`v12-mod-maintain` は、`v12-mod`（起点 `bc19d4568ac1ee3a3e8d89d6e11d82449bbde444`）に機能を足したり、見た目や API を変えたりせずに、セキュリティ・性能・コード品質を改善するブランチ（2026-12-07 のオーナーの指示。[decisions.md](decisions.md)）。

- **してよいこと**（挙動が変わらない場合）: 実行環境の更新、パッケージの更新、DB へのインデックスの追加、クエリの最適化、そのほか性能・セキュリティ・品質を上げる変更。
- **しないこと**: 機能の追加、見た目・API の変更、インデックス以外のスキーマの変更（CI の schema-guard が拒否する）。
- **挙動を変える修正**（既存の不具合、セキュリティ修正）は、オーナーが 1 件ずつ判断してから入れる。判断は [decisions.md](decisions.md) に記録する。
- 既存の DB・ファイル・公開 URL・ActivityPub の識別子と鍵を保つ。本番サーバーへの接続・デプロイはしない。

## 進め方

1. **Phase 0**: CI を緑かつ決定的にする。
2. **Phase 1**: 挙動が変わらないことを示すゲート（回帰ハーネスと各行列）の穴を埋める。残りの作業項目は [gap-audit.md](gap-audit.md)。
3. **Phase 2**: 改善（依存・実行環境の更新、インデックス、クエリの最適化、承認されたセキュリティ修正）。作業の種類ごとに、守るゲートが揃ってから着手する（[gap-audit.md](gap-audit.md) の 1 章と 4 章）。

同一性を示せるのは、回帰ハーネスが最初に基準を記録したコミット（932b26e）以降に対してだけ。それより前の変更は受け入れ済みの差として扱う（[decisions.md](decisions.md)）。
今どの Phase にいるかは [status.md](status.md) の「現在地」。

## 作業の決まり

- **検証は Docker の中だけで行う。** ホストに Node や依存を入れない（ホストの Node は `.node-version` と版が違う）。下の「ゲートの回し方」を使う。
- **観測を先に、変更を後に。** 守りたい挙動がゲートに無ければ、変更前のコードで観測を足して基準を記録し、そのコミット（`test(regression): ...`）を先に入れる。挙動を変えるコミット（`perf`、`fix`、`build` など）と混ぜない。
- **基準の更新はレビューしてから。** 各スイートの `--record` は候補を作るだけで、コミット済みの基準を上書きしない。候補との差を読み、意図した差だけを基準に写し、理由（ケースの期待値、文書の記述）と同じコミットに入れる。並行作業では基準の再記録を 1 つずつ行う。手順は [回帰テスト基盤](regression-testing.md)。
- **既存の不具合は勝手に直さない。** 見つけたら重要度を付けて [v12-defects.md](v12-defects.md) に書き、v12 の挙動のまま基準に残す。直すと決まったら、基準の更新を同じコミットに入れ、差が修正の効果だけであることを確かめる。
- **インデックス**: 規則は [indexes.md](indexes.md) の冒頭（通常の `CREATE INDEX`、エンティティへの `@Index`、ベンチと EXPLAIN の添付）。一意インデックスには、[gap-audit.md](gap-audit.md) の M10 のガードができるまで触れない。
- **依存の更新**: 1 パッケージ 1 コミット（2026-12 からの決まり。10 月の更新はまとめて行った）。[依存契約](../../scripts/regression/dependency-contracts.mjs) で旧版の期待値を先に固定する。
- **CI が正。** push 後に GitHub Actions の `Maintenance validation` と `Screen comparison` を確認する。ローカルの成功は CI の成功を意味しない。失敗時も証拠が artifact（`maintenance-*-<SHA>`、14 日保存）に残る。
- **画面とブラウザの比較**: ローカルの runner は Debian の Chromium、CI はランナーの Chrome を使う。ローカルでだけ出る差は、ブラウザの差であることがある。文字の幅を CI に合わせるため、runner には CI の Ubuntu と同じ Liberation フォントを入れている（無いと Chart.js の比較で座標がずれる）。
- **言語**: 文書は日本語、コミットメッセージとコードコメントは英語。コミットは `type(scope): summary`（2026-10-24 以降。`test(regression)`、`perf(db)`、`fix(...)`、`build(...)`、`ci(maintenance)`、`docs(maintenance)` など）。

## ゲートの回し方

[maintenance-env](../../scripts/maintenance-env/compose.yml) は CI に合わせた構成（Node 24.22.1、Yarn 1.22.19、PostgreSQL 18、Redis 7）の runner を立てる。ブラウザーだけは異なり、runner は Debian の Chromium、CI はランナーの Chrome を使う。checkout は読み取り専用でマウントされ、依存・ビルド・結果は runner の `/work` にだけ置かれる。

```sh
docker compose -f scripts/maintenance-env/compose.yml up -d --build
docker compose -f scripts/maintenance-env/compose.yml exec runner sync-source   # ソースを編集するたびに
docker compose -f scripts/maintenance-env/compose.yml exec runner gates          # Maintenance validation の各段を順に（1 時間以上かかる）
docker compose -f scripts/maintenance-env/compose.yml exec runner gates build regression-build write   # 一部だけ（行列は regression-build が要る）
```

[gates](../../scripts/maintenance-env/gates.sh) は CI の `Maintenance validation` の各段（エイリアス検査と依存のインストール、ハーネスの単体テストと追跡ファイルの不変、型検査、ビルド、マイグレーションと HTTP smoke、Jest、フロントエンドの比較、回帰ハーネス、読み取り 3 変種・配信・書き込み・画面の行列）を CI と同じ順に実行し、段ごとの結果を 1 行ずつ出す。ログは runner の `/work/.maintenance-regression/gates/` に残る。
次のものは gates に含まれない。

- 3 インスタンスの HTTPS 連合試験（`yarn test:federation`）: コンテナを起動するため Docker が要り、runner の中では動かない。
- 変更行のカバレッジ（`yarn test:regression:patch`）: 連合試験のカバレッジを合算して判定するので、CI の結果で確かめる。ローカルで回すと、連合試験だけが通る行が未実行として出る。
- 決定性（同じビルドでの実行ごとの差）: `docker compose ... exec runner node scripts/regression/determinism.mjs 5 <suite>` で別に確かめる（先に `gates build`。回帰用のビルドはスクリプトが行う。[回帰テスト基盤](regression-testing.md) の「決定性」）。
- 画面の A/B 比較（`Screen comparison`、`screen-ab.yml`）: push の前後のコミットを比べるので、CI の結果で確かめる。

各スイートの `--record` が runner の中に作った候補（`/work/.maintenance-regression/...`）は、`docker compose -f scripts/maintenance-env/compose.yml cp runner:/work/<path> <ホストのパス>` でホストに取り出し、差を読んでからコミット済みの基準に写す。
性能のベンチは `scripts/regression/bench/` にあり、runner の中で `node scripts/regression/bench/<name>.mjs` として実行する（先に `node scripts/regression/build.mjs`）。

## 本番反映前の条件

- 影響するアドバイザリーをすべて個別に判定し、残件・回避策・未検証を明記する。
- ログイン、投稿、公開範囲、添付、通知、検索、管理機能の比較テストを行う。
- 管理下の検証用連合相手と送受信・署名・再配送を確認する。
- 本番側でバックアップの復元・切り戻しを確認する。公開 URL、ユーザー/投稿 URI、鍵を保持する。
- 大きな DB のロック・実行時間は小さな DB で証明できない。必要なクエリを現地で評価する。
- OS、PostgreSQL、Redis、リバースプロキシもサポート中の版と安全な設定にする。

本番の情報は秘密値や個人データをチャットに貼らず、値を含まない構造・版情報から確認する。確認した結果は [status.md](status.md) の「本番構成」に書く。

## 文書の地図

- 現在の状態: [進捗と残件](status.md)、[オーナーの判断の記録](decisions.md)、[ゲートの穴埋めの計画と作業項目の状態](gap-audit.md)、[既知の不具合](v12-defects.md)
- ゲート: [回帰テスト基盤](regression-testing.md)（全体と手順）、[読み取りの行列](read-matrix.md)、[配信の行列](stream-matrix.md)、[書き込みの行列](write-matrix.md)、[画面の行列](screen-matrix.md)、[連合試験](federation-testing.md)
- 性能: [インデックス](indexes.md)
- セキュリティ: [公式アドバイザリー全 48 件の影響確認（2026-10-28）](advisory-impact-2026-10-28.md)、[セキュリティパッチと許容した挙動変更](security-patches-2026-10-25.md)
- 依存: [依存パッケージ更新（2026-10-23）](dependency-updates.md)、[2026-10-24](dependency-updates-2026-10-24.md)、[2026-12](dependency-updates-2026-12.md)、[フロントエンド保守](frontend-maintenance-2026-10-24.md)
- 型と旧コード: [型整合性の修正](type-safety.md)、[未使用コードの整理](legacy-code.md)

日付の付いた報告は、その時点の記録として残している。後で状況が変わった箇所には「後日の注記」を付けている。

## 起点の記録（2026-10-23。更新しない）

保守作業の起点で行った調査と最初の変更の記録。数値や「次の修正順序」は当時のもので、現在の状態は [status.md](status.md) にある。

このブランチは `v12-mod` の `bc19d4568ac1ee3a3e8d89d6e11d82449bbde444` を起点とする。
本番サーバーへの操作・接続・デプロイは行っていない。本番投入の承認を意味しない。
既存の DB・ファイル・公開 URL・ActivityPub の識別子と鍵を維持することを優先する。
DB 全体を開発環境へコピーする必要はない。

### 調査結果（2026-10-23、日本時間）

公式の [Misskey Security Advisories](https://github.com/misskey-dev/misskey/security/advisories) を
一覧の 1〜5 ページから 48 件取得した。6 ページ目は空だった。
本文・URL・確認状態は [misskey-advisories.json](misskey-advisories.json) に保存している。
版番号だけでは派生版への影響を確定できないため、修正済みと確認したもの以外は
`requires-source-review` としている。この件数は影響が確定した脆弱性の数ではない。

起点のロックファイルを npm registry の Yarn Classic audit で監査した。
[dependency-audit-baseline.json](dependency-audit-baseline.json) は修正前の記録であり、
最新の残件一覧ではない。直接・間接・開発用の依存を含む。同じ GHSA はスコープ内で重複を除いている。
スコープをまたいだ合算はできない。

| スコープ | 固有アドバイザリー | Critical | High | Moderate | Low |
| --- | ---: | ---: | ---: | ---: | ---: |
| root | 91 | 1 | 41 | 43 | 6 |
| backend | 224 | 8 | 105 | 89 | 22 |
| client | 118 | 1 | 49 | 55 | 13 |
| service worker | 23 | 0 | 15 | 7 | 1 |

監査警告だけでは、外部からの到達性、攻撃条件、ランタイムでの使用の有無は確定しない。
逆に、監査がゼロでも Misskey 本体、OS、ネイティブライブラリ、設定の安全性は証明できない。
この段階では、全脆弱性が修正済み・全機能の互換性確認済みとは言えない。

再監査は、指定の Node を有効にしてリポジトリ直下で実行する。
ネットワークエラーや結果の欠落は成功扱いにしない。

```sh
node scripts/maintenance-audit.mjs /tmp/misskey-dependency-audit.json
```

### 当時の変更

- Node.js 24.22.1（調査時の最新 24 系 LTS）を `.node-version` と Dockerfile に指定。
  Node 26 系 Current は本番の第一候補にしない。将来の 24 系セキュリティ更新は継続する。
- Node 24 で廃止された JSON import assertion を通常の JSON 読み込みへ置き換え、
  同じ manifest をビルド時にコピーする。manifest の内容や DB は変えない。
- Node 24 対応の `re2` と、現行 Node に対応する `@sinonjs/fake-timers` に更新。
- Bull を 4.16.5 に更新し、Node 24 でエラーになる旧 msgpackr を更新。
  日本語・絵文字を含むジョブの Redis 保存・再読込を検証する。
- グラフのテストは日付だけを仮想化し、PostgreSQL の I/O に必要なスケジューリングを止めない。
- FileInfo のテストから、すでに本体では無効化されている AiService の誤った依存を除去。
  AI 判定機能の再実装・復活は行わない。
- 空だった MetaService のスイートに DB 初期化・キャッシュ・設定更新・旧データ選択の検証を実装。
- **GHSA-cc6r-chgr-8r5m**: MiAuth コールバックの XSS を修正。
  [上流 13.3.1 の修正](https://github.com/misskey-dev/misskey/blob/13.3.1/packages/frontend/src/pages/miauth.vue)
  に合わせて絶対 HTTP/HTTPS URL のみ許可する。トークン発行前に検証する。
  正常なクエリと fragment は保持し、session を正しく更新する。
  JavaScript/data/file などの URL と相対 URL は拒否するため、これらに依存した連携アプリは見直しが必要。
- 子パッケージも frozen lockfile でインストールする。
- 保守ブランチの CI はローカル DB/Redis でビルド・マイグレーション・HTTP smoke・全 Jest を実行。
  本番の鍵・資格情報や外部の連合サーバーを必要としない。

### 当時の検証方法と限界

（後日の注記: 現在の検証は上の「ゲートの回し方」で行う。）

Node は `.node-version`、Yarn はルート `package.json` の指定に合わせる。

```sh
yarn install --frozen-lockfile --non-interactive
yarn clean
yarn build
yarn jest
```

`.config/test.yml` は必ず使い捨ての小さな DB と専用 Redis を指すこと。
この版のテストは **DB のスキーマを削除・再作成する**。
本番の設定・DB・Redis を使ってはいけない。
CI は `.github/misskey/test.yml` の隔離サービスだけを使用する。

本体の既存 build スクリプトは TypeScript エラーを許して JavaScript を出力するため、
ビルド終了コードだけを型チェック成功と解釈しない。起点には 220 件の診断があった。
型エラーを見える形で減らし、後で厳密な型チェックを CI の必須条件にする。
ブラウザー操作の E2E、連合相互運用、大規模データの性能、本番環境の復元は別途検証が必要。

マイグレーションは、通常起動用の小さな DB で実行する。
テスト用 DB はテストが自動同期するので、テスト実行後にそこへ migration を適用しない。
起動中のアプリは以下で HTML・API・実際のクライアント bundle・Web manifest を検証できる。

```sh
MAINTENANCE_SMOKE_URL=http://127.0.0.1:3000 node scripts/maintenance-smoke.mjs
```

### 次の修正順序（2026-10-23 時点）

（後日の注記: 2 は済んだ。1 と 4 は大部分が済んだ（1 のうち GHSA-m2gq・GHSA-qqrm などは未修正）。3 と 5 は未着手の部分が多い。現在の残件は [status.md](status.md)。）

1. **連合の入力検証**: HTTP 署名の必須ヘッダーと Digest、署名対象と本文の対応、
   JSON-LD の正規化・検証順序、actor / object / id / url の権限境界を照合する。
   関連: GHSA-3f39-6537-3cgc、GHSA-2vxv-pv3m-3wvj、GHSA-38jx-423m-g387、
   GHSA-w8x2-gpq6-jxvf、GHSA-m2gq-69fp-6hv4、GHSA-qqrm-9grj-6v32 など。
   拒否する攻撃と、引き続き受理する正当な署名を両方テストする。
2. **SSRF と外部取得**: DNS 再解決、リダイレクト、IPv4/IPv6、プロキシ経由を含めて
   HttpRequestService / DownloadService / URL preview の実経路を確認する。
   単純な URL 文字列のブロックだけでは解決済みにしない。
3. **認可・XSS・ファイル処理**: Bull dashboard、第三者アプリ権限、投稿公開範囲、RSS リンク、
   MiAuth 以外の遷移先、カスタム絵文字 ZIP の展開・meta.json 内のファイル参照を確認する。
   旧コードには `outputPath + '/' + record.fileName` があり、書庫外の参照を優先調査する。
4. **依存パッケージ**: 到達可能な高リスク依存から更新する。koa、multer、sanitize-html、
   form-data、jsrsasign、systeminformation、sharp とそのネイティブ依存等を個別に検証する。
   一律の強制 resolutions や監査を黙らせる除外だけでは修正済みと扱わない。
5. **互換性と本番移行**: 復元可能なバックアップをサーバー側で確保し、
   小さな匿名化フィクスチャと schema-only 情報で実 DB の構造差を確認する。
   本番の PostgreSQL/Redis/OS の版、プロキシ、ファイル保存先、実コミット、独自変更はまだ未確認。
   DB スキーマの変更が必要なら個別に説明・検証する。

### 当時のローカル検証結果

- Node.js 24.22.1、Yarn 1.22.19 で frozen install と clean build が完了。
- Jest: 6 スイート、45 テストすべて成功。テストの除外・無効化は行っていない。
- Node 24 のプロセスを専用ポートで起動し、HTML、meta API、クライアント JS、Web manifest の応答を確認。
- ローカルの起動用フィクスチャ DB は migration が pending なし。
  Node 更新の前後で schema-only dump を比較し、スキーマが変わらないことを確認。
  これは本番 DB の検証ではない。
- この時点の backend build には 219 件の TypeScript 診断が残っていた（後日の注記: 0 件にし、型エラーでビルドと CI を失敗させるようにした。[type-safety.md](type-safety.md)）。
- CI の結果は GitHub Actions の `Maintenance validation` を確認する。
  ローカル成功は Actions 完了や本番の動作保証を意味しない。
