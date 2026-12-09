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
| `IDX_notification_notifieeId_id_unread` on `notification ("notifieeId", id) WHERE "isRead" = false` | `i` と自分の詳細を返す API の未読通知の判定（`COUNT`）、`i/notifications` の `unreadOnly`、既読化（`readNotification` の UPDATE とその後の未読判定、`notifications/mark-all-as-read`） |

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

残る課題: ミュートを持ち通知の多いユーザーの未読件数は速くならない。クエリの形（`Not(In(...))`）の変更は書き込み側の共有処理にも及ぶので、別の候補として扱う。

## 2026-12: 未読のダイレクトメッセージ

マイグレーション: `packages/backend/migration/1796790000000-unread-messaging-message-index.js`

| インデックス | 対象のクエリ |
| --- | --- |
| `IDX_messaging_message_recipientId_unread` on `messaging_message ("recipientId") WHERE "isRead" = false AND "recipientId" IS NOT NULL` | `i` と自分の詳細を返す API の未読のダイレクトメッセージの判定（`COUNT`） |

[bench/me-unread-indexes.mjs](../../scripts/regression/bench/me-unread-indexes.mjs)（メッセージ 100 万件、受け取った 10 万件がすべて既読の利用者）で、実際の `i` を比べた。
未読の判定はどれも同一で、この利用者の `i` は 27 ms → 7 ms（判定のクエリは受信した全行を読む 38 ms の Bitmap Heap Scan から、2 ページの 0.3 ms へ）。
インデックスは 1.5 MB（表は 112 MB）。`isRead` を変える更新は HOT にならなくなるが、メッセージの量は少ない。

同じベンチマークで、アンテナの未読の判定（`antenna_note ("antennaId") WHERE NOT read`）も試したが、効果はなかった。
`findOneBy` の `LIMIT 1` に対し、プランナーは自分のアンテナの行が多く未読も多いと見積もって表を先頭から読み、インデックスの有無にかかわらず 190 万行を捨てる。
これは見積もりの問題で、インデックスでは直らない。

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
