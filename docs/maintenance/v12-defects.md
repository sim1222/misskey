# v12-mod の既知の不具合（挙動同一性ゲートの作成中に発見）

このブランチの方針は「v12-mod の外形挙動を維持する」ことなので、不具合は見つけても勝手に直さず、1 件ずつ修正するかを判断する。
修正すると決めたものは、ゲートの基準を同じコミットで更新し、差分が修正の効果だけであることを確認する。
行番号は `packages/backend/src` からの相対パス。「観測」は回帰ハーネス・読み取り行列の基準で挙動を確認済み、「ソース」はソースだけで確認したもの。

## 修正済み

| 不具合 | 対応 |
| --- | --- |
| `AntennaService` が Redis のリスナーを束縛せずに登録し、作成後のアンテナに再起動までノートが入らない | 修正（f852c6e） |

## 未判断（重要度順）

| 重要度 | 箇所 | 内容 | 確認 |
| --- | --- | --- | --- |
| 高 | `core/remote/activitypub/ApResolverService.ts:150-163`（`resolveLocal`） | 標準ポートの本番では自ホストの URI を DB から直接描画し、公開範囲を見ない。ログイン中の誰でも `ap/get` で followers 限定・宛先指定・ローカル限定のノート本文を取得できる（`likes` も同様）。 | ソース（fixture は URL にポートがあり通らない） |
| 中 | `server/api/endpoints/users/recommendation.ts:62` | ログイン状態では常に 500。ユーザーのクエリにノートの別名を前提とする `generateBlockedUserQuery` を適用している。UI からは呼ばれない。 | 観測 |
| 中 | `core/entities/UserEntityService.ts:264-280` と `i/notifications.ts:121-140` | 未読通知フラグの判定が一覧と食い違う。インスタンスミュート・凍結ユーザーからの通知が未読のまま残る。ミュートを 1 件でも持つと、通知者のいない通知（アプリ・投票終了）の未読が立たない（`NOT IN` と NULL）。 | 観測 |
| 中 | `server/api/endpoints/channels/followed.ts:47,54` | `channel_following.id` でページングしながらチャンネル id を返すため、6 件以上フォローすると「フォロー中のチャンネル」の 2 ページ目が空になる・抜ける。 | ソース |
| 中 | `core/AntennaService.ts:87-93` ほか | 通知ありのアンテナにミュート中のユーザーのノートが入ると未読のまま残り、既読にする手段が無い（アンテナ削除のみ）。 | ソース |
| 中 | `core/UserCacheService.ts:29`（トークンごとのユーザーキャッシュ） | `i/update` がキャッシュを更新しないため、`showTimelineReplies` などの変更が再起動まで効かない。 | 観測 |
| 中 | `server/api/stream/channels/local-timeline.ts`、`global-timeline.ts` | 匿名の接続が local・global タイムラインを購読すると、返信のノートで `this.user.showTimelineReplies`（`user` が未定義）が例外になり、匿名の閲覧者には返信が一切届かない（未処理の rejection も出る）。 | 観測（配信行列） |
| 中 | `server/api/stream/channels/antenna.ts` | アンテナのチャンネルは資格情報も持ち主も確かめず、アンテナの ID を知っていれば誰でも（匿名でも）そのアンテナに入るノートを受け取れる（非公開ノートの本文は隠れる）。 | 観測（配信行列） |
| 低 | `server/api/stream/channels/user-list.ts:43` | `userListStream` のハンドラに束縛していない `send` を渡すため、リストへのメンバー追加・削除のイベントで例外になり、`userAdded` などが届かない（メンバーは 5 秒ごとの再読み込みで反映される）。 | 観測（配信行列） |
| 低 | `server/api/stream/channels/user-list.ts:36` | 資格情報を要求しないのに `this.user!.id` を読むため、匿名で購読すると初期化で例外になる。 | 観測（配信行列） |
| 低 | ストリーミングの接続（`server/api/stream/index.ts`） | 自分をブロックしているユーザーの一覧を接続時にしか読み込まないため、接続中にブロックされても相手のノートが届き続ける。 | 観測（配信行列） |
| 低 | `core/remote/activitypub/models/ApPersonService.ts:500` | `sharedInbox` も `endpoints` も無い Person の Update は、プロフィール更新後に例外を投げて inbox ジョブが再試行される。 | 観測 |
| 低 | アンテナ（`AntennaService`） | 修正後に表に出た設計上の問題。初回読み込み中の作成イベントで二重登録され得る。カスケード削除（グループ脱退・アカウント完全削除）で削除イベントが出ず、再起動までエラーが出る。 | ソース |
| 低 | `admin/show-users.ts:59`、`users.ts:59` | `state=adminOrModerator` の OR が括弧で囲まれず、管理者が後続の条件（origin・hostname・ミュート・ブロック）をすり抜ける。 | 観測（admin） |
| 低 | `federation/instances.ts:76,78` | `blocked` を指定し、ブロック中のホストが無いと `IN ()` で 500。 | ソース |
| 低 | 各所の `findOneByOrFail` など | 対象が無い・権限が無いときに 4xx でなく 500（`notes/state` の削除済みノート、`admin/show-user` のモデレーターによる管理者閲覧と存在しない id、`users/reactions`、`ap/get` の解決失敗、ノートの無いユーザーのフィード、ディスク情報の無い環境の `server-info`）。 | 一部観測 |
| 低 | `announcements.ts:94` | `withUnreads` を LIMIT の後に JS で絞るため、`limit=1 withUnreads=true` が空になり得る。 | 観測 |
| 低 | `admin/emoji/list.ts:95` | `query` 指定時に `limit+1` 件返る。全件取得後に JS で絞る。 | 観測 |
| 低 | `admin/emoji/list-remote.ts:99` | `sinceId` が逆向きに働く（明示の DESC がページングの ASC を上書き）。 | 観測 |
| 低 | `hashtags/search.ts:41` | `ORDER BY tag.count` が意図した列にならず人気順にならない。LIKE のワイルドカードを逃がしていない。 | ソース |
| 低 | `DriveFileEntityService.ts:104` ほか | ファイル 0 件のユーザーのドライブ使用量が NaN（JSON では null）。 | 観測 |
| 低 | `notes/translate.ts:64,68,74` | HTTP 200 で本文 `204` を返す。 | 観測 |
| 低 | `notes/reactions.ts`、`clips/notes.ts:90-94` | 見えないノートのリアクション一覧を返す。匿名の `clips/notes` が非公開ノートを（本文は隠して）列挙する。 | 一部観測 |
| 低 | `notes/polls/recommendation` | 自分をブロックしている人の投票を推薦する（投票すると失敗）。 | ソース |
| 低 | 宣言だけのパラメータ | `notes/reactions` の `sinceId`/`untilId`、`notes/search` の `host`/`offset`、`admin/abuse-user-reports` の `forwarded` を無視する。 | 観測 |
| 低 | `pinned-users.ts:46` | ホストを小文字化・punycode 化せず、`@u@Example.COM` が見つからない。 | ソース |
| 低 | `admin/show-user.ts:67` | サインイン履歴に並び順も件数上限も無い。 | ソース |
| 低 | `drive/files.ts:33`、`drive/stream.ts:32` | `type` の正規表現が数字・`+`・`.` を許さず、`video/mp4` などが 400。 | ソース |
| 低 | `core/UtilityService.ts:21,26` | `isSelfHost` がポート付きの `config.host` とポート無しのホスト名を比べ、非標準ポートでは自ホストをリモート扱いする。 | ソース |
| 低 | `miauth/:session/check`、`pages/like`、`i/unpin` | 書き込みを待たずに応答する（ハーネス側で吸収済み）。`i/unpin` の応答にピンが残ることがある。 | 観測 |
| 低 | `admin/ad/update`、`admin/federation/remove-all-following` | 誤ったリポジトリを注入している。 | ソース |
| 低 | `i/update-email` | メールアドレスの利用可否の判定が常に真になる。 | ソース |
