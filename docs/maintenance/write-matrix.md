# 書き込みの行列

読み取りの行列（[read-matrix.md](read-matrix.md)）とストリーミングの行列（[stream-matrix.md](stream-matrix.md)）が
読み取りと配信を比べるのに対し、こちらは **状態を変える操作** を比べる。エンドポイントの書き込み、キューの処理（db・objectStorage・
system・endedPollNotification・deliver・webhookDeliver）、外向きの HTTP（リモートのファイル・ActivityPub の相手・Webhook）と
メールの送信を、v12 の挙動を基準（`write-matrix-baseline.json`）として固定する。

## 構成

- [write-matrix.mjs](../../scripts/regression/write-matrix.mjs): 独立した fixture（出力 `.maintenance-regression/write-matrix`）で
  読み取り行列と同じ基本シード（[read-seed.mjs](../../scripts/regression/read-seed.mjs)）を作り、ドメインを固定の順で実行する。
  - ドメインは [write-domains/index.mjs](../../scripts/regression/write-domains/index.mjs) の配列の順に `setup` し、
    シナリオはフェーズ（`normal` → `late` → `last`）ごとに、その中ではドメイン順・宣言順に 1 つずつ実行する。
  - 各シナリオの結果を `write <domain> <scenario>` = `{ observation, runtimeErrors }` として記録する。`runtimeErrors` は
    そのシナリオの実行中（終了後のアイドル待ちまで）に増えた未処理の例外で、並べ替えてある。基本シードとドメインの `setup` の間の例外は `write setup runtime errors`。
  - シナリオの後にキューが一時停止したままなら問題として記録して再開する。別名のない ID が観測にあれば問題になる。
    問題は `summary.json`（ドメイン・シナリオ数・フェーズごとの数・呼んだエンドポイントと状態コード・問題）に書き、1 つでもあれば失敗する。
  - カバレッジは他の行列と同じく V8 から集め、下限は全体の回帰テストに任せる。
- ドメイン（[write-domains/](../../scripts/regression/write-domains/)）:
  - `example`: 契約を示す最小のドメイン。
  - `social`: グループ・リスト・通報・ドライブ・通知・フォローの解除と申請・Service Worker の購読・`ap/show`・クリップ・
    リモートユーザーの更新・アンテナの既読（`i` と `antennas/list`・`show` の未読、メインチャンネルの `unreadAntenna`・`readAntenna`・`readAllAntennas`）・
    メッセージの既読・`notes/unrenote`・ページ・プロモーション・`test`。
  - `account`: セキュリティキー・アカウント削除・エクスポートとインポート（db キュー）・一括既読・レジストリ・メールの確認・パスワードのリセット。
  - `admin`: 状態を変える管理 API（広告・絵文字・ドライブ・連合・招待・プロモーション・リレー・ユーザー・通報・アカウント削除）と、
    定期実行や到達しないコードからしか呼ばれないキューの処理。
  - 扱わないもの: `admin/server-info` と `server-info`（ホストの値）、`reset-db`（fixture と共有の Redis を消す）、Web Push の配送、
    オブジェクトストレージの削除（S3 の代役が要る）、HTTPS が必要なリレー・インスタンス情報の成功経路、チャートの処理（定期ジョブと競合する）。
  - 観測した v12 の不具合は [v12-defects.md](v12-defects.md) に載せ、行列では回避せずにそのまま固定する。

## ドメインの契約

```js
export default {
  name: 'drive',
  async setup(ctx) { return { owner: await ctx.signup('driveowner') }; }, // 任意。戻り値が state
  scenarios(ctx, state) {
    return [{ name: 'files/create stores a file', phase: 'normal', run: async () => observation }];
  },
};
```

- `phase` は省略時 `normal`。後続のシナリオを壊すもの（例: 古いアンテナが以後のノートごとに例外を出す）は `last`、
  他のシナリオの結果を前提にするものは `late` に置く。
- `run` は観測を返す。観測に含まれる ID はすべて事前に別名を付けておく（`ctx.alias`・`ctx.signup`）。
- 基本シードのユーザーや関係は変えない。シナリオが使うユーザーは `ctx.signup(name)` で作る（`wm<name>`、別名 `u:wm:<name>`）。
  エクスポート・インポートや signin のようなレート制限のある操作も、シナリオ専用のユーザーと `x-forwarded-for` で分ける。

## ctx

| 名前 | 内容 |
| --- | --- |
| `f`・`o`・`seed`・`tools` | fixture・Observations・基本シード・シードの `call`/`post`/`upload`（200/204 を前提にする） |
| `call(endpoint, params, user, { headers, raw })` | `{ status, body }` を返し、状態コードを確かめない。`params` が `FormData` なら multipart。`raw` で本文を文字列のまま返す（`headers` 付き）。毎回アプリのアイドルを待つ |
| `sql(text, params)` | 行の配列 |
| `alias(value, label)` | 未登録の値にだけ別名を付ける |
| `signup(name)` | シナリオ用のユーザー（`password` 付き） |
| `password` | `signup` が使うパスワード（signin・パスワードの確認を伴う操作用） |
| `errorBody(body)` | 500 の本文から `info.e.stack` を除き、`info.e` は message と code だけ残す。fixture のディレクトリは `<fixture>` |
| `uniquePng(text)` | tEXt チャンクを足した PNG。md5 による重複排除で既存のファイルにならない |
| `eventually(check, description, timeout)` | 条件が成り立つまで短い間隔でポーリングする |
| `runtimeErrors.snapshot()`・`since(mark)`・`waitFor(mark, count)` | 未処理の例外の数・増えた分・増えるまで待つ（`sendEmail` などの待たれない処理用） |
| `withMeta(updates, fn)` | 管理者で `admin/update-meta` し、`meta` を読んでキャッシュを更新してから `fn` を実行し、必ず元の値（`meta` テーブルの列）に戻す |
| `smtpMeta` | メールを SMTP シンクに送る設定。`withMeta(ctx.smtpMeta, ...)` として使う |
| `loopback` | [loopback-server.mjs](../../scripts/regression/loopback-server.mjs)。`route(method, path, answer)`・`requests`・`waitFor(predicate)`。別名 `<loopback>`・`<loopback-host>` |
| `smtp` | [smtp-sink.mjs](../../scripts/regression/smtp-sink.mjs)。`messages`（封筒・件名・本文・`normalized`）・`waitFor(count)` |
| `queues` | `deliver`・`inbox`・`db`・`objectStorage`・`system`・`endedPollNotification`・`webhookDeliver` の Bull キュー |
| `jobs` | [queue-tools.mjs](../../scripts/regression/queue-tools.mjs) の `capture`・`release`・`inject`（アイドル待ち付き）、`pause`・`remove`・`drained` |

## 道具

- **loopback-server**: 127.0.0.1 のランダムなポートの HTTP サーバー。固定の応答か関数で答え、全リクエストを
  `{ method, path, headers（既定は accept・content-type・user-agent・x-misskey-hook-secret だけ）, body, status }` で記録する。
  fixture の URL と互いに前方一致しないポートを選ぶ（正規化は基底 URL を別名より先に置き換えるため）。
  `verifyHttpSignature(entry, publicKeyPem)` で受信した inbox の署名とダイジェストを確かめる。
- **smtp-sink**: STARTTLS も AUTH も広告しない平文の SMTP。マルチパートを分解し、quoted-printable・base64・エンコードされたヘッダーを
  復号する。`normalized` は Date・Message-ID・境界文字列を伏せ、EHLO 名を含まない。
- **queue-tools**: `track` が開始時に各キューのグローバルな完了・失敗イベントを購読する（ジョブは完了時に消えるため結果はイベントにしか残らない）。
  `capture` はキューを全体で一時停止して操作を実行し、操作が足したジョブを数がそろうまでポーリングして `{ id, name, data }` で返す。
  `release` は再開して、そのジョブの完了・失敗・再試行待ち（`delayed`）を待つ。`inject` はアプリと同じジョブオプションで足して結果を待つ
  （`promote: true` で遅延ジョブをすぐ実行）。`remove` はロック中なら再試行して消す。
- **zip-writer**: 無圧縮の ZIP（時刻は 1980-01-01 固定）。絵文字のインポート用。
- **webauthn**: シードから決まる P-256 の資格情報、`i/2fa/key-done` 用の `none` アテステーション（自前の小さな CBOR エンコーダー）、
  `/api/signin` 用のアサーション。
- **png-text**: PNG に tEXt チャンクを足す。

## 決定性のための規則

- 新しい ID・URL・秘密の値は観測の前に意味のある名前で別名を付ける。番号での自動の別名に頼らない。
- 壁時計に依存する値（作成時刻・有効期限の残り）は記録しない。入力として与えた時刻は epoch ミリ秒、変化した時刻は「変わった」の真偽で記録する。
- 固定の待ち時間を使わず、イベントか短い間隔のポーリングとタイムアウトで待つ（基本シード直後の 2.5 秒の待ちだけは他の行列と同じ）。
- キューのジョブは `capture`・`release`・`inject` で扱う。deliver には基本シードの `.invalid` への再試行が遅延のまま残るため、
  deliver の遅延数を 0 と仮定しない。`.invalid` 宛ての配信は記録してから `remove` する。system キューを一時停止しない。
- リモートの相手の `post()` は inbox のワーカーの完了に加えてアプリのアイドルも待つ（ワーカーの完了がノートの保存より先に報告されるため）。
- 外向きの通信は loopback のサーバーと SMTP シンクだけ（アプリの許可は `127.0.0.0/8` と `::1`）。アプリに渡す URL は `127.0.0.1` の IP リテラルで書く。
- メタの変更は `withMeta` の中だけで行い、必ず元に戻す。

## 実行

```sh
node scripts/regression/build.mjs
node scripts/regression/write-matrix.mjs            # 基準と比べる（基準が無ければ失敗する）
node scripts/regression/write-matrix.mjs --record   # 候補を出力するだけで基準は上書きしない
node scripts/regression/determinism.mjs 5 write-matrix
```

基準（`scripts/regression/write-matrix-baseline.json`）は、候補（`.maintenance-regression/write-matrix/observations.json`）を
確認してから手で置く。単体テストは `node --test scripts/test/write-matrix.test.mjs`。
