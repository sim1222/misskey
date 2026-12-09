# v12-mod の既知の不具合（挙動同一性ゲートの作成中に発見）

このブランチの方針は「v12-mod の外形挙動を維持する」ことなので、不具合は見つけても勝手に直さず、1 件ずつ修正するかを判断する。
修正すると決めたものは、ゲートの基準を同じコミットで更新し、差分が修正の効果だけであることを確認する。
行番号は `packages/backend/src` からの相対パス。「観測」は回帰ハーネス・読み取り／配信／書き込みの行列の基準で挙動を確認済み、「ソース」はソースだけで確認したもの。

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
| 中 | `i/update-email` | `validateEmailForAccount` の戻り値（オブジェクト）を真偽で判定しているため `UNAVAILABLE` に到達せず、他のアカウントが確認済みのアドレスも受け付ける。 | 観測（書き込みの行列） |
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
| 低 | `admin/ad/update`、`admin/federation/remove-all-following` | 誤ったリポジトリを注入している（`admin/ad/update` は `usersRepository` を注入しており広告を更新できない。`remove-all-following` は常に 500）。 | 観測（書き込みの行列） |

## 未判断（書き込み系の検証の設計で発見）

書き込み系の API の成功ケースを設計する過程でソースから見つけたもの。行列で観測できるようになったものは順次「観測」に改める。

| 重要度 | 箇所 | 内容 | 確認 |
| --- | --- | --- | --- |
| 中 | `i/import-following.ts:62` ほか `i/import-*` | インポートのファイルを ID だけで探し所有者を確かめないため、他人のドライブのファイル ID を指定するとその内容を自分のアカウントに取り込める（他人が書き出したフォロー・ミュート・ブロック・リストの一覧を読める）。 | ソース |
| 中 | `UserCacheService` と `i/delete-account`・`admin/accounts/delete` | 削除したローカルユーザーのトークンがキャッシュに残り（期限なし）、再起動まで認証が通り続ける。 | ソース |
| 中 | `admin/reset-password.ts` | 管理者だけを保護しており、モデレーターがほかのモデレーターのパスワードをリセットできる。既存のトークンやセッションも失効しない。 | ソース |
| 中 | `PushNotificationService`（`sw/register`） | 購読のエンドポイントを検証せず、web-push の独自の HTTPS リクエストが送信先の制限（プライベートアドレスの拒否）を通らない。 | ソース |
| 中 | `ImportCustomEmojisProcessorService` | zip 内のファイル名をそのままファイルシステムのパスに使う（パストラバーサル。管理者のみ）。同名の絵文字をホストを問わず（リモートも）削除する。 | ソース |
| 低 | API の内部エラー全般 | 500 の応答に `info.e.stack`（サーバーのパスと行番号）を含める（情報の露出）。 | 観測 |
| 低 | `export-custom-emojis.ts` | 資格情報だけで、管理者でなくても全ローカル絵文字を書き出せる。 | ソース |
| 低 | アカウント削除（`DeleteAccountProcessorService`） | 削除の配送を被削除者の鍵で署名する処理と、ユーザー（と鍵）の物理削除が競合する。ノートの削除が外部キーの連鎖で他人の返信・Renote も消し、件数を更新しない。配送はインスタンスの全共有 inbox に送る。 | ソース |
| 低 | `admin/federation/update-instance.ts` | 更新を待たずに返し、配送側の 1 時間のキャッシュも更新しないため、停止の変更が最大 1 時間配送に効かない。 | ソース |
| 低 | `following/requests/cancel.ts` | リモートの相手への Undo を、申請の存在を確かめる前に送る（申請が無いエラーでも配送される）。 | ソース |
| 低 | `notes/unrenote.ts` | 引用も削除し、複数あると件数の更新が競合して Renote 数が残ることがある。 | ソース |
| 低 | `drive/files/upload-from-url` | 背景のアップロードの失敗を捕まえず、未処理の rejection になり利用者に失敗が伝わらない。 | ソース |
| 低 | エクスポート・インポートのジョブ全般 | `done` 形式の処理で例外を失い、失敗してもジョブが完了扱いになる。インポートの follow・リスト追加を待たずに投げる。 | ソース |
| 低 | `users/report-abuse`、`EmailService` | メールを `enableEmail` を見ずに送り、件名・本文を HTML に埋め込むとき逃がさない。送信を待たず失敗が未処理の rejection になる。 | ソース |
| 低 | `admin/emoji/add`・`copy`、`admin/drive/cleanup` | 名前の重複が 500 になり孤立したファイルが残る。cleanup がコピー・インポートしたローカル絵文字の元ファイルまで消す。エラーコードの綴りが `MO_SUCH_FILE`。 | ソース |
| 低 | `notifications/read`、`users/groups/pull`、`drive/folders/update` | 宣言したエラーを投げない（存在しない通知・メンバーでない相手が 204）。入れ子のエラーが親フォルダーのエラーと同じコード。 | ソース |
| 低 | `ap/show`（`ApPersonService.createPerson`） | ローカル判定を末尾の `/` なしの前方一致で行い、接頭辞を共有するホストやポートをローカルと誤認する。 | ソース |
| 低 | システムキューの定期ジョブ | デーモン無しでも定期ジョブ（期限切れミュートの確認、チャートの集計など）が時刻で動く。 | ソース |

## 未判断（書き込みの行列で観測）

書き込みの行列（[write-matrix.md](write-matrix.md)）のシナリオが v12 の挙動として固定しているもの。上の表と重なるものは載せない。

| 重要度 | 箇所 | 内容 | 確認 |
| --- | --- | --- | --- |
| 中 | `users/groups/pull`・`leave`・グループ削除と `AntennaService` | 連鎖削除でグループのアンテナが消えても `antennaDeleted` が出ず、以後の宛先指定でも返信でもないノートごとに、消えた参加行への `findOneByOrFail` が未処理の例外になる。 | 観測 |
| 低 | `i/2fa/key-done`・`remove-key`・`password-less` | 期限の確認より前にチャレンジを消す。同じ資格情報の再登録が主キー違反の 500 になる。検証の失敗がすべて 500。鍵を全部消しても `usePasswordLessLogin` が残り、鍵の無い状態でも `password-less` を有効にできる。 | 観測 |
| 低 | `reset-password`・`request-reset-password` | 不明・期限切れのトークンが一般的な 500。リセットしても既存のトークンやほかのリセットトークンを失効させない。トークンの削除を待たない。 | 観測 |
| 低 | `signup`（招待制） | 招待コードの確認と削除を待たずに行い、同時の登録で 1 つのコードを使い回せる。 | ソース |
| 低 | `page-push` | 任意の利用者が任意のページの所有者のストリームへ任意の `var` を送れる。 | 観測 |
| 低 | `promo/read` | プロモーションか、閲覧できるノートかを確かめず、見えないノートの存在が分かる。 | 観測 |
| 低 | `admin/delete-account` | 常に `soft: false` を渡し、リモートユーザーも物理削除する。不明な ID は 500。 | 観測 |
| 低 | `admin/reset-password` | リモートユーザーのプロフィールにもパスワードのハッシュを書く。 | 観測 |
| 低 | `admin/resolve-abuse-user-report` | ローカルの相手への `forward` を黙って無視する。 | 観測 |
| 低 | `admin/federation/delete-all-files` | ホストを小文字化・punycode 化しない。 | 観測 |
| 低 | `admin/queue/clear`、ファイル削除の処理 | キューの掃除・`deleteFile` のループ・`fs.unlink` を待たない。 | ソース |
| 低 | `CleanRemoteFilesProcessorService` | 件数を `+= 8` で数え過ぎ、更新を待たず、総数 0 で割り得る。 | ソース |
| 低 | `ImportCustomEmojisProcessorService` | close ハンドラーの例外が未処理でジョブが止まる。モデレーションログを書かない。 | ソース |
| 低 | `ExportUserListsProcessorService` | `ORDER BY` が無く、行の順序が実行計画で変わる（行列では並べ替えて記録）。 | ソース |
| 低 | `read-all-messaging-messages` | SQL を文字列の埋め込みで組み立てる（`array_append("reads", '${me.id}')`）。現状は ID なので悪用できない。 | ソース |
| 低 | `users/lists/delete` | 連鎖削除したリストのアンテナがメモリに残る。 | ソース |
| 低 | `following/invalidate` | 応答が外したフォロワーではなく呼び出し側を返し、フォロワーの unfollow の Webhook・ストリームが本人の操作のように出る。Reject の Follow の ID が合成したローカル URL。 | 観測 |
| 低 | `UserFollowingService.unfollow`・`removeFollow`（AP の Reject による `remoteReject`） | フォロー数の減算を待たずに相手を梱包するので、`unfollow` のストリームと Webhook の `followersCount` が減る前の値になることがある。 | 観測（配信行列の決定性実行） |
| 低 | `drive/files/delete` | 管理者・モデレーターが消すと `fileDeleted` が削除した側のストリームに出る。ノートの `fileIds`・`attachedFileTypes` が残る。重複排除で既存のファイルを返すと `upload-from-url` の不明な `folderId` が無視される。 | 観測 |
| 低 | `federation/update-remote-user` | 資格情報だけで呼べてレート制限が無い。ローカル・不明な ID が `ApiError` でなく 500。 | 観測 |
