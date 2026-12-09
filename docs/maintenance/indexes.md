# 追加したインデックス

スキーマの変更はインデックスの追加・削除だけを許す（[schema-guard.mjs](../../scripts/regression/schema-guard.mjs)）。
本番は PostgreSQL 18。マイグレーションは通常の `CREATE INDEX`（`CONCURRENTLY` なし）で、`migration:run` の 1 トランザクションのままメンテナンス時間に適用する。
作成中は対象テーブルへの書き込みが止まる（SHARE ロック）。

各インデックスは、エンティティの `@Index` にも同じ名前・列・条件で宣言する。テスト環境は synchronize で空のスキーマから作るので同じインデックスができ、
synchronize と `migration:generate` も削除を提案しない。TypeORM は同名のインデックスの `where` を比べないため、条件を変えるときは名前も変える。

選定の方針は [gap-audit.md](gap-audit.md) の 4 章（インデックスの追加）と M19 を参照。PR には本番規模の EXPLAIN（プランのノードと buffers）を添える。

## 2026-12: 停止中ユーザーと未読通知

マイグレーション: `packages/backend/migration/1796780000000-unread-notification-and-suspended-user-indexes.js`

| インデックス | 対象のクエリ |
| --- | --- |
| `IDX_user_suspended_id` on `user (id) WHERE "isSuspended" = true` | `i/notifications` が毎回実行する停止中ユーザーの除外（`NOT IN (SELECT id FROM "user" WHERE "isSuspended")`）、`admin/show-users` の `state=suspended` |
| `IDX_notification_notifieeId_id_unread` on `notification ("notifieeId", id) WHERE "isRead" = false` | `i` と自分の詳細を返す API の未読通知の判定（`COUNT`。後述の書き換えで `ORDER BY id DESC LIMIT 1` に変えた）、`i/notifications` の `unreadOnly`、既読化（`readNotification` の UPDATE とその後の未読判定、`notifications/mark-all-as-read`） |

[bench/notification-indexes.mjs](../../scripts/regression/bench/notification-indexes.mjs) で計測した（ユーザー 20 万、通知 500 万、未読 1%、
通知 50 万件のユーザー 2 人（未読あり・全部既読）と、ミュート 50 件・通知 2 万件のユーザー）。インデックスを消した状態と作った状態で、
実際の API（アプリが送る SQL そのもの）の応答時間と応答本文、主要なクエリの `EXPLAIN (ANALYZE, BUFFERS)` と返す行を比べ、どれも同一だった。

API（中央値、9 回）:

| API | 追加前 | 追加後 |
| --- | --- | --- |
| `i`（通知 50 万件） | 136〜156 ms | 6〜7 ms |
| `i`（ミュートあり・通知 2 万件） | 14 ms | 8 ms |
| `i/notifications` | 50〜52 ms | 24〜27 ms |
| `i/notifications` `unreadOnly`（全部既読、通知 50 万件） | 638 ms | 8 ms |
| `i/notifications` `unreadOnly`（その他） | 54〜60 ms | 24〜25 ms |
| `admin/show-users` `state=suspended` | 19 ms | 16 ms |

クエリ単体（簡略化した `i/notifications` の本体を含む）:

| クエリ | 追加前 | 追加後 |
| --- | --- | --- |
| 停止中ユーザーの抽出 | 20 ms、`Seq Scan on "user"`（hit 3634） | 0.03 ms、`Index Only Scan using IDX_user_suspended_id`（hit 3） |
| 未読通知の件数（ミュートなし） | 126〜155 ms、既存の `notifieeId` のインデックスで 46,430 ページ読む | 0.05〜0.7 ms、`Index Only Scan using IDX_notification_notifieeId_id_unread`（30 ページ以下） |
| 未読通知の件数（ミュートあり、通知 2 万件） | 7 ms | 0.5 ms、partial index の Bitmap Index Scan |
| 未読通知の件数（ミュートあり、通知 50 万件） | 115〜139 ms | 変わらない。`NOT ("notifierId" IN (...))` があるとプランナーが既存の `notifieeId` のインデックスを選ぶ（遅くはならない） |
| `i/notifications` の本体（簡略化） | 14〜18 ms | 0.3〜0.8 ms（停止中ユーザーの Seq Scan が消える） |
| `unreadOnly` の本体（簡略化、全部既読） | 609 ms（主キーを逆順に 79,000 ページ） | 0.04 ms、`Index Scan Backward using IDX_notification_notifieeId_id_unread` |

インデックスの大きさは 16 kB と 1.8 MB（通知 500 万件、未読 1%）。新しい通知は未読なので INSERT のたびに未読通知のインデックスに入り、
既読にする更新では増えない（更新後の行は条件を満たさない）。

ゲート: 回帰テストの `database schema indexes` にこの 2 本が加わった以外、回帰テスト・読み取りの行列（通常・プランナー・タイムゾーン）・配信・書き込み・画面の行列の基準は変わらない。

残る課題だったミュートを持ち通知の多いユーザーの未読判定は、後述の書き換えで解消した。

## 2026-12: 未読のダイレクトメッセージ

マイグレーション: `packages/backend/migration/1796790000000-unread-messaging-message-index.js`

| インデックス | 対象のクエリ |
| --- | --- |
| `IDX_messaging_message_recipientId_unread` on `messaging_message ("recipientId") WHERE "isRead" = false AND "recipientId" IS NOT NULL` | `i` と自分の詳細を返す API の未読のダイレクトメッセージの判定（`COUNT`） |

[bench/me-unread-indexes.mjs](../../scripts/regression/bench/me-unread-indexes.mjs)（メッセージ 100 万件、受け取った 10 万件がすべて既読の利用者）で、実際の `i` を比べた。
未読の判定はどれも同一で、この利用者の `i` は 27 ms → 7 ms（判定のクエリは受信した全行を読む 38 ms の Bitmap Heap Scan から、2 ページの 0.3 ms へ）。
インデックスは 1.5 MB（表は 112 MB）。`isRead` を変える更新は HOT にならなくなるが、メッセージの量は少ない。

同じベンチマークで、アンテナの未読の判定（`antenna_note ("antennaId") WHERE NOT read`）も試したが、インデックスだけでは効果がなかった。
`findOneBy` の `LIMIT 1` に対し、プランナーは自分のアンテナの行が多く未読も多いと見積もって表を先頭から読み、インデックスの有無にかかわらず 190 万行を捨てる。
後述の書き換え（`ORDER BY`）とインデックスの組み合わせで解消した。

## 2026-12: アンテナと通知の未読判定の書き換え

マイグレーション: `packages/backend/migration/1796800000000-unread-antenna-note-index.js`

| インデックス | 対象のクエリ |
| --- | --- |
| `IDX_antenna_note_antennaId_id_unread` on `antenna_note ("antennaId", id) WHERE "read" = false` | アンテナの未読の判定（`AntennaService.hasUnreadNote`）: `i` と自分の詳細を返す API、`antennas/list`・`show`・`create`・`update`（`AntennaEntityService.pack`）、収集から 2 秒後の `unreadAntenna`、既読化の後の `readAntenna`・`readAllAntennas` |

クエリの書き換え（返す真偽値は同じ）:

- アンテナの未読: `findOneBy({ antennaId: In(...), read: false })`（`LIMIT 1`）に `ORDER BY "antennaId", id` を付ける。
  既読化の後の `countBy(...) === 0` も同じ判定にした。4 か所の判定を `AntennaService.hasUnreadNote` にまとめた。
- 未読通知（`getHasUnreadNotification`）: `count()`（`take` は無視され `COUNT(DISTINCT id)` になる）を、
  同じ条件（ミュートの `Not(In(...))` もそのまま）の `ORDER BY id DESC LIMIT 1` にする。インデックスは前述の `IDX_notification_notifieeId_id_unread`。

`LIMIT 1` だけでは、プランナーは「自分のアンテナの行は多く、未読も多い（表全体の割合）」と見積もって表を先頭から読み、
自分の行がすべて既読だと最後まで読む。`ORDER BY` を付けると、表を読む案は全件の並べ替えが要る見積もりになり、
並び順どおりに引ける部分インデックスが選ばれる。アンテナが 1 つのとき `"antennaId"` は定数なので、並び順は `id` で効かせる
（そのため `("antennaId")` ではなく `("antennaId", id)` にした）。インデックスだけ、`ORDER BY` だけではどちらも効かない。

[bench/unread-and-hashtag-shapes.mjs](../../scripts/regression/bench/unread-and-hashtag-shapes.mjs)（`antenna_note` 255 万行・未読 100 万、
通知 254 万件）で、現在の文と候補の文を同じデータで比べ、返す判定はすべて同一だった（クエリ単体、中央値）:

| ケース | 現在 | 書き換え＋インデックス |
| --- | --- | --- |
| アンテナ 3 つ・50 万行すべて既読 | 126〜130 ms（Seq Scan、255 万行を捨てる） | 0.15 ms |
| アンテナ 1 つ・30 万行すべて既読 | 95〜102 ms | 0.14 ms |
| アンテナ 2 つ・未読 30 万 | 0.2 ms | 0.15 ms |
| アンテナ 1 つ・最古の 1 行だけ未読 | 0.1〜0.2 ms | 0.14 ms |
| 通知 50 万件すべて既読・ミュート 50 件 | 61 ms（`COUNT`） | 0.2 ms（`Index Scan Backward using IDX_notification_notifieeId_id_unread`） |
| 未読はミュート中の相手からだけ・未読あり・一般の利用者 | 0.2〜0.3 ms | 0.2〜0.3 ms |

書き換え後のコードで、同じデータの実際の API を [bench/unread-flags-api.mjs](../../scripts/regression/bench/unread-flags-api.mjs) で計測した（中央値、11 回）。
未読の判定はデータどおり（アンテナは u3・u4 だけ未読、通知は u7 だけ未読）だった。

| API | 書き換え前 | 書き換え後 |
| --- | --- | --- |
| `i`（アンテナ 3 つ・すべて既読） | 105〜110 ms（[me-unread-indexes.mjs](../../scripts/regression/bench/me-unread-indexes.mjs) の同じ形のデータ） | 9 ms |
| `i`（アンテナ 1 つ・すべて既読、未読 30 万、最古だけ未読） | — | 8 ms |
| `i`（通知 50 万件すべて既読・ミュート 50 件） | —（判定のクエリ単体で 61 ms） | 9 ms |
| `i`（アンテナも通知も少ない利用者） | 7〜8 ms | 7 ms |
| `antennas/list`（アンテナ 3 つ） | — | 2 ms |
| `antennas/show`（アンテナ 1 つ・30 万行すべて既読） | —（判定のクエリ単体で 95〜102 ms） | 2 ms |

インデックスは未読の行の数に比例する（未読 100 万行で 36 MB、表は 157 MB）。読まれないアンテナの未読は溜まり続けるので、
本番では `antenna_note` の未読の行数を見てから適用時間を見積もる。`read` を変える更新はもともと `read` のインデックスがあるので HOT にならない。

ゲート: 書き込みの行列に、アンテナの未読（3 つと 1 つ、片方だけ既読、すべて既読）とメインチャンネルのイベントを固定するシナリオを
書き換えの前に加え、現在のコードで基準を記録した。回帰テストの `database schema indexes` にこの 1 本が加わった以外、基準は変わらない。

## 2026-12: プロフィールのハッシュタグ

マイグレーション: `packages/backend/migration/1796810000000-user-tags-gin-index.js`

| インデックス | 対象のクエリ |
| --- | --- |
| `IDX_user_tags_gin` on `user USING gin (tags)` | `hashtags/users`（そのタグをプロフィールに付けた利用者） |

`:tag = ANY(user.tags)` はどのインデックスも使えず `user` 表を全件読むので、同じ意味の `user.tags @> ARRAY[:tag]::varchar[]` に書き換えた
（タグは正規化済みの文字列で NULL にならず、配列の要素も NULL を含まない）。TypeORM は GIN を宣言できないため、
エンティティには `IDX_NOTE_TAGS` と同じく `@Index('IDX_user_tags_gin', { synchronize: false })` だけを書き、作成はマイグレーションに任せる
（synchronize で作る単体テストの環境にはこのインデックスが無いが、結果は変わらない）。

[bench/hashtag-indexes.mjs](../../scripts/regression/bench/hashtag-indexes.mjs)（ユーザー 20 万・うちタグあり 2 万、`followersCount` は 20 通りで同点が多い）で、
並べ替え 6 通り・`origin`・`state`・`limit`・該当 3 人と 0 人の 10 通りを比べ、どれも同じ行・同じ順だった
（GIN のビットマップ走査も表の物理順に行を渡すので、同点の並びも変わらない）。クエリ単体は 13 ms → 0.3〜3 ms。
インデックスは 360 kB（表は 30 MB）。`tags` が変わらない更新でも、HOT にならない更新では GIN にも項目が入る（`fastupdate` の保留リストにまとめて入り、後で本体に移る）。

ゲート: 読み取りの行列（`hashtags/users` の並べ替え・`origin`・`state`・大文字のタグ、プランナーの variant を含む）と回帰テストの基準は、
`database schema indexes` にこの 1 本が加わった以外変わらない。

## 見送った候補

### `notification ("notifieeId", id)`（2026-12）

`i/notifications` の一覧を、主キーの逆順の走査ではなく利用者ごとの範囲で引けるようにする候補。
[bench/notification-list-index.mjs](../../scripts/regression/bench/notification-list-index.mjs)（上の 2 本を作った状態、通知 500 万件、
通知 50 万・1 万・200・古い 27 件の利用者）で、通常・`untilId` で中ほどから・種類で絞った `limit: 30` の 3 通りを実際の API で比べた。
応答はすべて同一だったが、12 通り中 11 通りは 23〜40 ms のまま変わらず（大半は取得した通知の組み立ての時間）、
改善は種類で絞った 1 万件の利用者の 1 通り（128 ms → 36 ms）だけだった。インデックスは 194 MB（表は 440 MB）で、
通知の INSERT と既読化の UPDATE のたびに更新が増えるため見送った。種類で絞った一覧の遅さが本番で問題になったら再検討する。

### `note ("userId", id)`（2026-12）

`users/notes` を作者ごとの範囲で引けるようにする候補。[bench/note-user-index.mjs](../../scripts/regression/bench/note-user-index.mjs)
（ノート 200 万件、作者のノート 5 万・約 1,000・約 100・古い 30 件）で、通常・`untilId` で中ほどから・`includeReplies: false` で `limit: 30` の 3 通りを
実際の API で比べた。応答はすべて同一で、時間は追加前 17〜26 ms、追加後 16〜25 ms とほぼ変わらなかった（既存の `userId` のインデックスと並べ替えで足りており、
残りはノートの組み立ての時間）。インデックスは 77 MB（表は 436 MB）で、ノートの INSERT ごとに更新が増えるため見送った。

一覧系の API は取得した行の組み立てが時間の大半を占めるため、インデックスで大きく変わるのは、毎回の要求で走る件数の判定や全件の走査を消すものに限られる。
以後の候補は、まず実際の API でこの傾向を確かめてから選ぶ。

### ハッシュタグの前方一致検索（2026-12、判断待ち）

[bench/unread-and-hashtag-shapes.mjs](../../scripts/regression/bench/unread-and-hashtag-shapes.mjs) と
[bench/hashtag-indexes.mjs](../../scripts/regression/bench/hashtag-indexes.mjs)（ユーザー 20 万・うちタグあり 2 万、ハッシュタグ 30 万、照合順序 `en_US.utf8`）で調べた。

- ハッシュタグのタイムライン（`notes/search-by-tag`、`:tag <@ note.tags`）は v12.13 の GIN（`IDX_NOTE_TAGS`）を使っており、0.2〜0.5 ms で問題ない。
  `note.tags` と `user.tags` には検索に使えない B-tree（配列全体の比較用）も残っている。
- `hashtags/users` は前述の GIN と書き換えで解消した。
- `hashtags/search`（`name LIKE 'q%'`）は、照合順序が C でないと一意インデックスを使えず全件を読む（API 15〜17 ms、`a` だけで 42 ms）。
  `name varchar_pattern_ops` のインデックスで 1〜5 ms（`a` は 31 ms）になるが、返す順序が変わる。`ORDER BY tag.count` は
  `count(tag)`（グループごとに 1 の定数）と解釈されるので、順序は実行計画で決まる。いまは `id` 順の GroupAggregate から渡るのでおおむね `id` 順、
  インデックスを使うと HashAggregate になって順序が変わり、一致が `limit` 以下（`abc1` の 6 件）でも並びが違った。
  v12 の欠陥（[v12-defects.md](v12-defects.md) の `hashtags/search.ts:41`）の挙動を変えることになるので、持ち主の判断を待つ。
