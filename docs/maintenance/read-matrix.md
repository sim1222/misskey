# 読み取り経路の行列テスト

クエリ最適化・インデックス追加・依存更新で、読み取り API の **返す行・順序・ページ境界・梱包内容** が変わらないことを
CI で保証するための追加ゲート。既存の回帰ハーネス（[regression-testing.md](regression-testing.md)）と同じ fixture・正規化・
決定性の仕組みを使い、データ量と組み合わせだけを増やす。

API ごとのクエリ特性は [endpoint-query-inventory.json](endpoint-query-inventory.json) に分類した
（312 API 中、読み取り 151、一覧 92）。エージェントがソースから抽出した資料であり、行列の対象選定と最適化候補の起点に使う。
誤りがあり得るため、行列は実際の応答だけを正本にする。

## 実装状況

最初の段階として、次を実装した。以降はシードの形と API を段階的に足し、追加ごとに基準をレビューして再記録する。

- シード（[read-seed.mjs](../../scripts/regression/read-seed.mjs)）: 閲覧者 2 人（`showTimelineReplies` の有無）、
  フォロワー・フォロー先・相互・無関係・ミュート中・ブロックしてくる側・ブロックした側、リモート 1 ホスト。
  各ユーザーの全 visibility と localOnly、返信（閲覧者宛・他人宛・ミュート中ユーザーから）、純 Renote、引用、リモートの公開ノート。
- 行列（[read-matrix.mjs](../../scripts/regression/read-matrix.mjs)）: `notes/timeline`・`hybrid-timeline`・`local-timeline`・
  `global-timeline` と、5 人分の `users/notes` を、閲覧者（本人 2 人・無関係・匿名）× ページング 19 種で 438 ケース。
  各カーソルは窓より小さい `limit` とも組み合わせ、窓のどちらの端を残すかを観測する。
- 記録: ケースごとに `{ status, rows: [[別名, 行の digest]] }`。シードの ID と作成時刻はシード上の役割名で別名にする。
  シードに無い ID が応答に出たら、出現順の自動採番はせずにその場で失敗する。
- 実行: `--variant normal` と `--variant planner`（`enable_seqscan`・`enable_bitmapscan`・`jit` を off）が
  同じ [read-matrix-baseline.json](../../scripts/regression/read-matrix-baseline.json) と一致すること。CI の `validate` で両方、
  `determinism` で通常設定を 5 回実行する。カバレッジは変更行の判定に合算する。

行列はソースマップ付きのテスト用ビルドを使う。単独で実行する前に `node scripts/regression/build.mjs`
（または同じビルドで `yarn test:regression`）を実行しておく。

```sh
node scripts/regression/build.mjs
node scripts/regression/read-matrix.mjs --variant normal
node scripts/regression/read-matrix.mjs --variant planner
node scripts/regression/read-matrix.mjs --variant normal --record   # 候補を出力するだけで基準は上書きしない
```

未実装: 同時刻の群と aid の一周対策、一意でない並びの正規化、boolean・enum の変化、その他の読み取り API、
副作用を持つ読み取り、クエリ数の記録、ストリーミング。

## 構成

- `scripts/regression/read-matrix.mjs`: 独立した fixture（専用 DB・アプリプロセス・出力先）で、シード → 行列 → 比較を行う。
  既存の `run.mjs` の観測（アカウント数・タイムライン・DB 行）を汚さないため、同じアプリには入れない。
- 2 回実行する。
  1. 通常のプランナー設定。
  2. `ALTER DATABASE ... SET enable_seqscan = off` を migration 後・アプリ起動前に設定。小さなシードでは
     planner が新しいインデックスを使わないため、インデックス経路でも同じ結果になることをこちらで確認する。
  どちらも同じ基準 `scripts/regression/read-matrix-baseline.json` と完全一致しなければ失敗する。
- 実行ごとの V8 カバレッジを出し、変更行カバレッジは回帰・連合・行列のカバレッジを合算して判定する。
- 決定性ジョブの繰り返しには通常設定の行列だけを入れる。プランナー変種は push ごとに 1 回。

## シード（決定的）

API と署名付き inbox だけで作る（DB 直接挿入はリモート Actor の鍵登録のみ。既存 inbox fixture と同じ方式）。
各書き込みの後に `f.idle()` で非同期の後処理（通知・アンテナ・未読・ミュートワード）の完了を待つ。
作成したエンティティは作成順に別名（`<u3>`, `<n17>` 等）を付け、応答順が変わっても以降の別名がずれないようにする。

- 閲覧者 `viewer` と、関係ごとのユーザー: フォロー中・相互・フォロワー・無関係・ミュート中・ブロック中・ブロックされている・
  鍵アカウント（承認済み/未承認）・凍結済み・`showTimelineReplies` の有無。
- リモート: 2 ホスト・各 1 Actor。片方のホストを `viewer` がインスタンスミュート。
- `viewer` のミュートワードを先に設定してから投稿する（`muted_note` は投稿時に作られるため）。
- ノート: 全 visibility × localOnly、返信（自分宛・他人宛・ミュート中ユーザー宛）、純 Renote・引用・Renote の Renote、
  CW、添付（画像/非画像/センシティブ）、投票、ハッシュタグ、メンション、specified 宛先、チャンネル投稿、削除済み。
- リスト・アンテナ・チャンネル・クリップ・お気に入り・リアクションを `viewer` 視点で用意。
- 閲覧者は `showTimelineReplies` の有無で 2 人（判定は閲覧者側の値）。フォロー 0 件の閲覧者も用意する。
- 梱包で隠れる形: 自分の followers ノートを public で Renote、非フォロワーの閲覧者宛 followers 返信、
  閲覧者をメンションした followers ノート、メンションだけで `visibleUserIds` に無い specified ノート（inbox）、
  返信先・Renote の Renote の内側への閲覧者のリアクション、カスタム絵文字（ノート・リアクション・リモート）、
  投票済みの単一・複数選択、`isCat`・アバター・バナー。
- フィルタの形: スレッドミュート、閲覧者がブロックした側（タイムラインでは除外されない）と閲覧者をブロックした側、
  ミュート中ユーザー・ミュート中ホストへの返信と Renote、`users/notes` でミュート中ユーザー本人、
  リストにミュート・ブロック中ユーザー、投稿後に凍結したユーザー、削除済みアカウント。
- 純 Renote の判定境界: 本文なしで添付だけ・投票だけ・CW だけの引用。
- チャンネル: フォロー済み・未フォローのチャンネル投稿、チャンネルノートのチャンネル外 Renote。
- 添付: `fileType` 配列（`image/*` を含む）と `excludeNsfw`、センシティブと非センシティブの混在。
- ミュートワード: 全ユーザー共通で 5 分キャッシュされるため、プロセスで最初の投稿より前に設定する。
  設定前のノートが遡ってミュートされないこと、正規表現のミュートワードも含める。
- 既定の `limit` を超える件数の一覧を少なくとも 1 つ作る。
- **境界の形**:
  - フィルタされる行を `limit` の窓の内側と境界に置く（limit=1、窓のちょうど外）。
  - リモートノートの `published` を一部同一にして `createdAt` が同時刻の行を作る。
  - NULL を含む列（`replyId`/`renoteId`/`channelId`/`userHost`/`fileIds` 空配列）の組み合わせ。

## 行列

対象: 在庫で `mutates=false` かつ一覧/単体/集計を返し、外部サービス不要のもの。チャートは既存どおり形状のみ。
ActivityPub の outbox・followers・following・featured のページングも含め、localOnly ノートが AP で拒否されることも確認する。
閲覧者: 匿名・本人・フォロワー・無関係・ミュート中・ブロック中・管理者のうち、その API の認証要件で意味のあるもの。

パラメータは API の入力スキーマから生成する。

- 参照 ID（`userId`, `noteId`, `listId`, `antennaId`, `channelId`, `clipId`, `groupId`, `tag`, `query` 等）はシードの候補表から。
- boolean と enum は、ノート系タイムライン（約 10 API）だけ「既定」「1 つずつ反転」「全て true」「全て false」。
  その他の API は既定とページング 3 種程度に絞る。
- ページング: 既定・`limit=1`・`limit=3`・`limit=100`・`limit=0`/`101`（拒否）、`offset`、既定応答から選んだ `untilId`・`sinceId`・両方、
  `sinceDate`・`untilDate`・両方、ID と日時の混在（ID が優先）、`sinceDate=0`（偽としてカーソル無し）。
  カーソルは同じケースの既定応答の要素から決定的に選ぶ。

### 一意でない並びと未定義の並び

並び替えキーが一意でない API は、同値の行の順序が PostgreSQL のプランに依存し、**変更前から非決定的**である
（アプリの挙動として残す）。インデックスの追加で本番でも変わり得る。

- 日時カーソル（`createdAt`）、`users` の sort、hashtags、featured・popular 系、`channels/featured`、`federation/instances`、
  `messaging/history` は、応答のうちキーが等しい連続区間の内部だけをシードの別名順に並べ直す。区間の間の順序・方向・件数は比較する。
  キーが応答に無い API は DB から ID で引いて区間を判定する。
- `limit`/`offset` が同値の区間を切るケースは、含まれる行自体が不定になるため生成しない。
- `ORDER BY` の無い API（在庫で `orderBy` が無いもの）は集合として比較し、該当一覧を基準ファイルに固定する。
- `notes/featured` は score 上位 30 件で切った後に JS で並べるため、30 件の境界に同点を作らない。

`aid` の末尾 2 文字は 1296 で一周するカウンタなので、同時刻の行どうしの ID の大小は一周をまたぐと作成順と逆になる。
同時刻のノート群を作る直前に、直近に生成された ID から一周までの残りを調べ、足りなければ観測されない書き込み
（行列の対象外のユーザーのレジストリ）で読み飛ばす。シード後に、同時刻の群の ID 順が作成順と一致することを DB で確認する。

### 副作用を持つ読み取り

`i/notifications`（既定で既読化）、`notes/mentions`・`antennas/notes`（未読の既読化）、`messaging/messages`（既読化）は、
副作用で後続ケースの結果が変わる。`markAsRead: false` があるものはそれを使い、無いものは行列の最後にまとめ、各呼び出し後に `f.idle()` で待つ。

## 記録と比較

一覧の全梱包内容を基準に保存すると巨大になるため、ケースごとに
`{ status, rows: [[別名, 行の digest], ...] }`（一覧以外は応答全体の digest）を記録する。
行の増減・移動は別名で、梱包内容の変化は行の digest で分かる。差があれば、そのケースの正規化済み応答を出力に保存し、
CI では `REGRESSION_BASE_REF` の応答を再生成して並べて比較できるようにする。

- シード後に全テーブルの ID に別名を付ける。inbox で作った行は API 応答に出ないため `uri` で DB から引く。
  応答に未知の ID が出たらその場で失敗させ、出現順の自動採番が後続ケースへ連鎖しないようにする。
- 時刻は `<timestamp>` に潰さず、シードした行の `createdAt` は `<time:別名>` に置き換える。
  それ以外の時刻だけを `<timestamp>` にする。

### SQL クエリ数

- `probe-hooks` に pg クエリの累積カウンタと読み取り用 IPC を追加する。
- 各ケースを 2 回呼び、**2 回目**のクエリ数を記録する（初回はキャッシュの状態とケース順に依存し、`packMany` の並列取得で件数自体も揺れる）。
  1 回目と 2 回目の応答が同じであることも比較する。
- 通知・未読・アンテナ・メッセージは 2 秒後の遅延処理を持つため、シード後 2.5 秒以上待ってから行列を始める。
- 時刻で切れるキャッシュ（meta の 5 分更新、チャートの 20 分保存、TypeORM の Redis クエリキャッシュを使う `stats`・`hashtags/trend`）
  を持つ API は件数の対象外にする。
- 件数の増加は失敗とし、同じレビューで基準を更新した場合だけ認める（依存更新や正当な分割で増えることがある）。
  減少は最適化の成果として基準更新を促す。

### プランナー設定の変種

`ALTER DATABASE ... SET` は新しいセッションにだけ効き、アプリのプールは起動後に接続するので十分。
新しい接続で `SHOW` して効いていることを確認する。変種は `enable_seqscan=off`・`enable_bitmapscan=off`・`jit=off`。

## 実装の順序

1. fixture に出力先と DB 設定の引数を追加し、行列用の独立実行を可能にする。リモート Actor の準備を inbox から部品化する。
2. シードと別名付け。
3. スキーマからのパラメータ生成とケース列挙（純関数としてテスト）。
4. 記録・比較・同時刻区間の正規化（純関数としてテスト）。
5. 2 回実行・カバレッジ合算・CI 組み込み・決定性ジョブへの追加。
6. クエリ数の記録と増加ゲート。
7. ストリーミング（home/local/hybrid/global/antenna/userList/channel）の配送行列は別のゲートとして後で作る。
