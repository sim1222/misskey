# セキュリティ保守の回帰テスト

`v12-mod-maintain` のパッチ前後を比較するための基盤。実データをコピーせず、
毎回空の PostgreSQL DB に実際の migration を適用し、小さなデータを API で作成する。
アプリ本体のコード、DB 定義、認証やレート制限をテスト用に変更しない。

## 実行する検証

| 層 | 観測・検証するもの |
| --- | --- |
| 既存単体テスト | 画像、暗号、メール、キューのシリアライズ、チャート集計、型境界、既修正不具合など。Jest のソースカバレッジも保存 |
| 全登録 API | 実行中のアプリから一覧・メタデータ・入出力スキーマを IPC で取得。不正トークン、認証必須、管理者・モデレーター限定、アプリ権限、宣言された不正な入力型、POST 専用 API の GET 拒否を、該当する全エンドポイントで確認 |
| 機能シナリオ | 登録・ログイン、プロフィール、MiAuth・旧アプリ認証、権限・失効、パスワード変更、TOTP、レート制限、フォロー・承認・拒否、ミュート・ブロック、投稿・返信・引用・Renote・リアクション・お気に入り・投票・削除・ピン留め、カーソルページング |
| 公開範囲 | public / home / followers / specified × 本人 / フォロワー / 無関係なユーザー / 未認証。本文が非表示になるケース、タイムラインへの混入、ActivityPub による匿名取得も確認 |
| その他の機能 | ドライブの実 multipart アップロード・元画像のバイト一致・メタデータ・所有権、個人・グループメッセージ、リスト・クリップ・Pages・チャンネル・ギャラリー・アンテナ・Registry・Webhook 設定・お知らせ・管理操作・ハッシュタグ・検索・全チャート系の応答形状 |
| WebSocket | main チャンネルの接続確認と、実際の Registry 更新による Redis 経由のイベント配送 |
| 連合送信側 | Actor・Note・フォローグラフ・Outbox・WebFinger の実 HTTP 応答、非公開ノート・フォローグラフの拒否、Follow を受けた Accept の配送ジョブ内容 |
| 連合受信側 | テスト用の既知のリモート Actor と RSA 鍵を用意。署名付き HTTP → Bull → 実 InboxProcessor → DB の Follow / Create / Like / Undo / Delete、Create の再送、署名改変・不正な本文・未署名リクエストの拒否。受信時刻も入力と一致するか確認 |
| ブラウザ | Chromium で匿名画面、実際のログイン操作、日本語・絵文字を含む投稿とタイムライン表示、設定・ドライブ・通知画面、CSS 適用、未処理例外と HTTP 5xx。スクリーンショットと Playwright trace を保存 |
| 永続化 | 全テーブルのカラム・型・既定値・制約・インデックス。主要機能の保存行、プロフィール、アカウント権限・カウンターを、拒否テスト後にも比較 |

追加時点では **312 API 中 190 API に正常系の実行がある**。
これは 190 API の全入力・全分岐を検証したという意味ではない。
API ごとの実行ケース・正常系・拒否ケース・未検証箇所を毎回生成する `inventory.md` / `inventory.json`
が現在の範囲の正本。API の追加やスキーマ変更も比較対象になる。

従来の `packages/backend/test/_e2e`・`test/tests` と Cypress は、古いモジュール構成や
DB リセット方法を含み、そのまま復活させていない。新しいシナリオは別途実行される。

## 実行方法

保守作業ではホストに Node や依存を入れず、下の maintenance-env（Docker）の中で実行する（[README](README.md) の「ゲートの回し方」）。
この節の前半は、各コマンドが何を前提にしているかの説明として残している。

Node と Yarn はリポジトリ指定の版を使い、依存を frozen lockfile でインストールし、
`yarn build` でフロントエンドもビルドしておく。テスト DB は **PostgreSQL 18** を使い、
接続時にメジャーバージョンを検証する。ローカル PostgreSQL のユーザーには
テスト用 DB の作成・削除権限が必要。既存 DB の名前を渡すオプションは設けていない。

```sh
yarn test:regression:harness
# Docker で隔離した PostgreSQL 18 と Redis を起動する
yarn test:services
# 最初の一度（既存の Chromium を指定する場合は不要）
node node_modules/playwright-core/cli.js install chromium

yarn test:regression
```

既存の Chromium を使う場合は `REGRESSION_CHROMIUM=/usr/bin/chromium` を指定する。
CI はランナーにある Chrome / Chromium を優先し、見つからない場合に
`install --with-deps chromium` を使う。ブラウザ準備は 10 分で打ち切る。
PG の接続先は `REGRESSION_PG_HOST` / `PORT` / `USER` / `PASSWORD`、
Redis は `REGRESSION_REDIS_HOST` / `PORT` で指定できる。ホストは loopback のみ許可する。
アプリのポートは通常は空きポートを使い、`REGRESSION_APP_PORT` で固定できる（スクリーンショットの A/B 比較で 2 回の実行の
ホスト名を揃えるため。固定したポートでは同時に 1 つの fixture しか動かせない）。
既定値は PG `127.0.0.1:54318` / `postgres`、Redis `127.0.0.1:56318`。
`yarn test:services --down` は専用ラベルを持つこの 2 コンテナだけを削除する。
PG のデータは tmpfs 上にあり、コンテナ削除時に失われる。
通常の `.config/default.yml`・`.config/test.yml` を読んだり書き換えたりしない。

ホストに Node や依存を入れずに CI と同じ構成で検証する場合は、
[maintenance-env](../../scripts/maintenance-env/compose.yml) を使う。Node 24.22.1・Yarn 1.22.19・Chromium の runner と、
runner のネットワーク名前空間を共有する PG 18（54312）・Redis 7（56312）を起動する。
checkout は読み取り専用でマウントし、依存・ビルド・レポートは名前付きボリュームの `/work` にだけ置く。

```sh
docker compose -f scripts/maintenance-env/compose.yml up -d --build
docker compose -f scripts/maintenance-env/compose.yml exec runner sync-source
docker compose -f scripts/maintenance-env/compose.yml exec runner yarn install --frozen-lockfile
docker compose -f scripts/maintenance-env/compose.yml exec runner yarn build
docker compose -f scripts/maintenance-env/compose.yml exec runner yarn test:regression
```

ソースを編集したら `sync-source` を再実行する。`docker compose ... down -v` でボリュームごと削除できる。

CI の検証を一度に回すときは `docker compose -f scripts/maintenance-env/compose.yml exec runner gates`（[gates.sh](../../scripts/maintenance-env/gates.sh)）を使う。段の一覧と、gates に含まれないもの（連合試験、変更行のカバレッジ、決定性、画面の A/B 比較）は [保守作業の README](README.md) の「ゲートの回し方」にある。

生成物は `.maintenance-regression/latest/` に出る。同じ checkout での実行は直列に行う。
Actions の `Maintenance validation` でも全検証を行い、失敗時も生成済みの結果を
`maintenance-regression-<SHA>` artifact として 14 日間保存する。

読み取り API の行・順序・ページ境界・梱包内容は、別の fixture で [読み取り行列](read-matrix.md) が検証する。

実際の 3 サーバー間の HTTPS 配送・受信は、追加の
[コンテナ連合試験](federation-testing.md)で実行する。

## 比較とパッチの進め方

1. 修正前に `yarn test:regression` を通し、再現する攻撃入力と正常入力を用意する。
2. 変更する機能が `inventory.md` で未検証なら、まず専用の正常系・拒否系・保存内容の
   シナリオを追加する。一般的な認証拒否の成功を、その機能の正常系の代わりにしない。
3. 脆弱性を修正し、攻撃入力を拒否することと、正常入力の互換性を検証する。
   不具合修正・セキュリティ修正は、その挙動を示すテストと関連づける。
4. `observations.json` とコミット済みの `scripts/regression/baseline.json` に差があれば
   CI は失敗し、`behavior-diff.json` が JSON のパス・変更前・変更後を示す。
   セキュリティ修正で意図する差も例外なく出す。
5. 意図した差だけを確認して基準を更新する。`yarn test:regression:record` は候補を
   `latest/observations.json` に作るだけで、既存の基準を上書きしない。
   ケースの期待値・セキュリティ上の理由・基準 JSON の変更を同じレビューに含める。
   不明な差をまとめて承認する許可リストは設けていない。
6. パッチ前の SHA に対し次を実行する。CI の push 時には直前 SHA で自動実行する。

   ```sh
   REGRESSION_BASE_REF=<パッチ前の40桁SHA> yarn test:regression:patch
   ```

   既定では `latest` の回帰テストのカバレッジだけを使う。読み取り行列・連合試験のカバレッジも含めるには
   `REGRESSION_PATCH_COVERAGE` に `:` 区切りで渡す（[連合試験](federation-testing.md) を参照）。
   変更したバックエンドの実行行に未実行箇所がある、または変更した分岐に未実行の
   経路があれば失敗する。カバレッジ未取得のファイルも失敗する。
   この確認だけで応答の正しさを判断せず、必ず意味のある結果の検証も加える。

## 決定性

同じビルドの観測は毎回完全に一致しなければならない。一致しない比較は、挙動の変化を隠すことも、
変化していない挙動を変化に見せることもある。

- アプリは通知・既読化などの一部の書き込みを API の応答後に行う。通知の ID は書き込み時刻順のため、
  次の操作を先に送ると、後の操作の通知が先の ID を得ることがある。
  通知を生む操作は `notified()` で包み、DB にその行が現れるまで次の操作を送らない。
  待ち合わせは DB を直接読むため、観測は増えず、順序の比較もそのまま残る。
  API でポーリングすると観測と既読状態を変えるので使わない。
- `i/2fa/done` は現在の 30 秒ステップの TOTP だけを受け付ける。ステップの終わり 5 秒以内なら次のステップまで待ってから生成する。
  アプリの許容幅は変えない。
- push ごとに、回帰ハーネス全体・読み取り行列（通常設定）・配信行列（[stream-matrix.md](stream-matrix.md)）・画面の行列（[screen-matrix.md](screen-matrix.md)）・書き込みの行列（[write-matrix.md](write-matrix.md)）をそれぞれ 5 回実行する（手動実行では回数を指定できる）。
  CI では「スイート × 回」ごとに `determinism-run` ジョブが 1 回ずつ記録し（`determinism.mjs record <suite> <n>`）、
  `determinism` ジョブがスイートごとに全回を集めて比べる（`determinism.mjs compare <suite>`）。
  ローカルでは回数とスイート名を渡すと順に記録して比べる。スイートごとの `<suite>-report.json` は、実行間の差（`unstablePaths`、非決定性）と、全実行に共通する基準との差（`baselineDrift`、挙動の変化）を分けて出す。
  各実行の `vsBaseline` は実行ごとの生の差分で、非決定的なパスも含む。
  どちらがあっても失敗する。

```sh
node scripts/regression/determinism.mjs 5               # 全スイート
node scripts/regression/determinism.mjs 5 read-matrix   # 読み取り行列だけ
```

- アプリのプロセスには `scripts/regression/probe-hooks.mjs` を `--import` で読み込む。未処理例外の記録に加え、
  待ちの `setImmediate` と pg クエリを数え、`f.idle()` は両方が 0 のまま 50ms 経つと返る（最大 8 秒で失敗）。
  `run.mjs` は `Observations` の `settle` に `f.idle` を渡し、API・HTTP の呼び出しごとに応答を受けてから
  アイドルを待ち、それから呼び出しを返す。待ちが失敗しても、その応答は記録し、状態コードの検査を先に報告する。
  読み取り行列は `Observations.api` を使わず、シードの書き込みごとに `f.idle()` で待つ。v12 には応答の後に `await` せずに DB を書く処理がある（`miauth/:session/check` の `fetched`、
  `pages/like` の `likedCount` など）。待たないと次の要求がその書き込みと競合し、CI で観測が揺れた。
  書き込みの前に 300ms の遅延を注入したビルドでは、待たないハーネスは 2 か所とも失敗し、待つハーネスは基準と一致した。
  この待ちは、応答後に終わる書き込みの結果を観測から隠す。`await` を外す変更は観測に出ないため、
  未 await の書き込みを増やす変更はレビューで扱う。
  同じ要求の中で競合する値は応答後の待ちでは揃わない。`i/unpin` はピンの DELETE を待たずに同じ要求内でユーザーを組み立てるため、
  応答の `pinnedNoteIds` / `pinnedNotes` は v12 でも揺れる。こうしたフィールドは `o.racy(name, fields)` で値を `<racy-in-v12>` に置き換え
  （キーの有無は比較に残る）、確定した状態は次の読み取り（`unpinned profile`）で観測する。`o.racy` はコード上の競合を確認した箇所にだけ使う。
  `run.mjs` は DB 行の比較の前にも `f.idle()` で待つ。`setTimeout` で遅らせた処理（通知・未読・アンテナ・メッセージの 2 秒後の確認）は
  数えない。これらは読み取りとイベント発行だけで、比較対象の行を書かない。

新しいシナリオを加えるときは、`Observations` を通さない書き込み（`fetch`、ブラウザ操作など）の後には自分で `f.idle()` を呼ぶ。
応答後に非同期で書かれる行（通知、既読、キュー処理、統計）を観測・順序に含めるなら、
先にその行を DB で待つ。待ち合わせを入れずに基準を再記録しない。

## スキーマの凍結

この保守ブランチで許すスキーマ変更はインデックスの追加・削除だけである。
[frozen-schema.json](../../scripts/regression/frozen-schema.json) は v12-mod の migration 154 件の SHA-256、
カラム・制約（`baseline.json` と同じ正規化）、長さ・精度付きの正確な型、enum の値を固定する。

- `yarn test:regression:harness` は、凍結した migration の内容が変わっていないこと、以後に追加した migration が
  `queryRunner.query` にリテラルの `CREATE [UNIQUE] INDEX` / `DROP INDEX` だけを渡すことを静的に確認する。
  `CONCURRENTLY` は、`migration:run` が全 migration を 1 つのトランザクションで実行するため現状は拒否する。
  大きなテーブルへのインデックスは、通常の `CREATE INDEX` をメンテナンス時間に適用すると決めた（2026-12-09、[indexes.md](indexes.md)）。
- `run.mjs` は migration 後のスキーマを凍結値と比較し、インデックス以外の差、無効・未完了のインデックスがあれば失敗する。
  型と enum は別のクエリで取り、`baseline.json` の観測は変えない。

## fixture の部品

- `fixture({ output, databaseSettings })`: 出力先（`.maintenance-regression/<output>`）と、アプリ接続前に
  `ALTER DATABASE ... SET` で適用するプランナー設定（`enable_*`、`*_cost`、`jit` だけを許可）。適用した設定は `database-settings.json` に残す。
- [remote-actor.mjs](../../scripts/regression/remote-actor.mjs): 既知のリモート Actor を DB に登録し、その鍵で署名した
  アクティビティを inbox に送る。受理されたものは inbox ワーカーの完了まで待つ。外部への取得は発生しない。

## レポートの読み方

- `observations.json` / `behavior-diff.json`: HTTP のステータス・JSON・Content-Type・
  Cache-Control、WebSocket イベント、連合の出力・キュー・保存行、DB スキーマ等。
- `inventory.md` / `.json`: 全 API のケース別の実行状況。`uncovered` を明記。
- `security-inventory.md` / `.json`: 公式アドバイザリーごとの確認状況と専用テストの対応。
  修正済みとした項目にテストの対応がなければ失敗する。一般的な認証テストで
  すべてのアドバイザリーを検証済みにすることはない。
- `coverage/index.html` / `lcov.info` / `coverage-final.json`: 実プロセスの V8 カバレッジを
  ソースマップで TypeScript に対応づける。読み込まれないソースも 0 として含める。
  全体と認証・入力検証・投稿・連合の主要ファイルには、コミット済みの最低値を適用する。
  ソースマップを有効にするのはテスト用ビルドで、通常ビルドの設定は変えていない。
- `changed-coverage.json`: パッチの変更行・分岐の未実行箇所。
- `browser.json` / `browser-trace.zip` / PNG: ブラウザの要求・エラーと操作記録。
- `application.log` / `migrations.log` / `v8/`: 起動・DB 初期化・キュー処理・生の実行記録。
- `runtime-errors.json`: アプリの未処理 Promise rejection / 例外。アプリのログ出力や
  例外処理を止めずにプロセスから観測し、メッセージと発生元も基準との比較対象にする。
- `packages/backend/coverage/`: Jest 単体テスト側のカバレッジ。実プロセス側とは別に保存。

乱数 ID は同一 ID の参照関係を保った別名に置き換え、インスタンスのランダムなポート、
生成した鍵・トークン・ファイルアクセスキー・QR コード、ISO の時刻を正規化する。
null、キーの有無、公開範囲、権限の配列、要素の順序、本文、エラーコードは残す。
時刻の正しさが要件のケースでは別途明示的に比較する。チャートは応答形状を比較し、
数値の集計は既存のチャート単体テストで確認する。

## 残る範囲と限界

全挙動の網羅や、未知の脆弱性がないことを保証するものではない。特に次は追加が必要。

| 領域 | 現時点の限界・パッチ時に加えるべき検証 |
| --- | --- |
| 連合の相互運用 | 別のコンテナ連合試験で同じ版の Misskey 3 台の discovery・配送・Announce・Update・投票・リモート添付等を検証。他実装、鍵更新、LD-signature、リレー、機能の全組み合わせは未検証 |
| 外部サービス | 外向き TCP をテストプロセスで拒否し、ブラウザも同一 origin に制限。S3、OAuth 外部プロバイダー、CAPTCHA、DNS・リダイレクトを含む SSRF、URL プレビュー、RSS、SMTP サービスとの実相互運用には専用の相手役が必要 |
| セキュリティ攻撃の再現 | 全登録 API に共通の拒否検証はあるが、48 件の公式アドバイザリーすべてに攻撃再現テストがある状態ではない。`misskey-advisories.json` の適用確認・専用回帰ケースを各パッチで追加し、テスト成功だけで修正済みに変更しない |
| 非同期・運用 | Redis による権限状態の伝播を状態で待つ。複数 worker・複数ノードの競合、再起動中のジョブ、障害復旧、並行実行、長時間の漏れ、負荷・DoS は未検証 |
| 認証 | パスワード・TOTP・MiAuth・旧アプリの主要フローは検証。メールアドレスの確認とパスワード再発行は [書き込みの行列](write-matrix.md) の account ドメインで固定した。WebAuthn 実機、全 cookie・CSRF 条件の検証は別途必要 |
| UI | Chromium の主要操作。主要な画面の構造・スタイル・スクリーンショット（モバイル幅、ダークモード、デッキを含む）は [画面の行列](screen-matrix.md) と `screen-ab.yml` の A/B 比較で見る。全画面・Firefox/WebKit・アクセシビリティ・全 XSS 入力は未検証。操作の安定化のため装飾アニメーションは無効化 |
| DB 互換性 | 空 DB への migration と小さい再現データでの操作を確認。巨大 DB の移行時間・ロック・実行計画・データの特殊値は保証しない。スキーマやデータ変換を変更する場合は、対象の旧スキーマと特殊値を再現する小さな移行 fixture が必要 |
| バックグラウンド機能 | 削除・import/export・一括整理等の全ジョブ、すべての設定組み合わせ、OS・ネイティブ依存の全形式は未検証 |

通常の起動経路を `NODE_ENV=production` で通し、認証・CAPTCHA・レート制限を
`NODE_ENV=test` で迂回しない。daemon 起動とクラスタ化のみ止める。
DB はランダム名の `regression_*` だけを作成・削除し、Redis は固有 prefix のキーだけを
削除する。FLUSHDB/FLUSHALL は使用しない。アプリの設定とメディア書き込み先も
専用ディレクトリに隔離する。既存設定・本番データ・外部の利用者には接続しない。

カバレッジには宣言・スキーマの評価や DI 初期化も含まれる。高い行カバレッジを
機能網羅率や安全性と同一視せず、API の正常系一覧、拒否系、実際の保存結果を併せて読む。

## テストによって確認した既存不具合

アンテナの作成・更新・削除は HTTP では成功していたが、`AntennaService` が Redis に渡す
`onRedisMessage` の `this` が束縛されておらず、`push` / `findIndex` / `filter` を
undefined に対して呼ぶ未処理 Promise rejection が発生していた。プロセスがアンテナ一覧を読み込んだ後に作ったアンテナには
再起動までノートが入らなかった。利用者の判断で修正し（コンストラクタで束縛する）、基準からこの 3 件を外した。
作成と更新のイベントは読み取り行列の `antennas/notes` の期待で確かめる。削除のイベントは、反映されなければ
メモリに残ったアンテナへの `antenna_note` 挿入が外部キー違反の未処理 rejection になるため、空の実行時エラーの記録で確かめる。

## 追加時の実測（2026-10-23、日本時間）

- バックエンドの厳格な型検査、通常のバックエンド・クライアント・SW ビルドが成功。
- 既存 Jest 14 スイート・82 テストが成功。単体テスト側は行 46.95%、関数 26.73%。
- 隔離・比較・変更行判定・lockfile のテスト 10 件が成功。
- 実アプリの回帰テストは 1,604 観測。独立した新規 DB で再実行し、基準との差は 0。
- PostgreSQL 18 でも 1,604 観測と既存 82 テストが成功。旧 PG 15 の基準との差は、
  PG 18 がカタログに表示する 757 件の NOT NULL 制約の追加だけだった。
  制約の削除や API 応答・保存内容の変化がないことを確認して基準を更新した。
- 実アプリ側は行約 78.4%、分岐約 65.9%、関数約 71.3%。これらは別々の計測であり、
  Jest 側の割合を足したり、全機能の検証率と読んだりしない。
