# 読み取り経路の行列テスト

クエリ最適化・インデックス追加・依存更新で、読み取り API の **返す行・順序・ページ境界・梱包内容** が変わらないことを
CI で保証するための追加ゲート。既存の回帰ハーネス（[regression-testing.md](regression-testing.md)）と同じ fixture・正規化・
決定性の仕組みを使い、データ量と組み合わせだけを増やす。

API ごとのクエリ特性は [endpoint-query-inventory.json](endpoint-query-inventory.json) に分類した
（312 API 中、読み取り 151、一覧 92）。エージェントがソースから抽出した資料であり、行列の対象選定と最適化候補の起点に使う。
誤りがあり得るため、行列は実際の応答だけを正本にする。

## 実装状況

第 1〜第 3 段階として、読み取り API 153 個のうち、外部サービスに依存するもの・書き込みをするもの・`test` を除く全 API を行列に入れた
（約 5,100 ケース。正確な数は実行ごとの `summary.json`）。時刻や環境で値が変わる API（チャート・統計・キュー・サーバー情報・`ping` など）は
キーと型だけを比べる（`shape`）。領域ごとのモジュールと、その範囲・固定した v12 の挙動・意図的に外したものは、各モジュールの先頭のコメントにある。

| 領域 | モジュール | 主な対象 |
| --- | --- | --- |
| timelines | [timelines.mjs](../../scripts/regression/read-domains/timelines.mjs) | 各タイムライン・`users/notes`・チャンネル・タグ検索・アンテナ・メンション |
| notes | [notes.mjs](../../scripts/regression/read-domains/notes.mjs) | `notes`・子/返信/Renote・会話・featured・投票のおすすめ・リアクション・クリップ・検索・show/state |
| users | [users.mjs](../../scripts/regression/read-domains/users.mjs) | ユーザー一覧・検索・関係・フォロー/フォロワー・ユーザーごとのクリップ/ページ/ギャラリー/リアクション・統計 |
| drive | [drive.mjs](../../scripts/regression/read-domains/drive.mjs) | 使用量・ファイル/フォルダの一覧と検索・添付先ノート・管理者のファイル閲覧 |
| content | [content.mjs](../../scripts/regression/read-domains/content.mjs) | チャンネル・クリップ・ページ・ギャラリー・ハッシュタグ・アンテナ定義 |
| messaging | [messaging.mjs](../../scripts/regression/read-domains/messaging.mjs) | メッセージ履歴とスレッド・グループ・招待 |
| admin | [admin.mjs](../../scripts/regression/read-domains/admin.mjs) | 通報・広告・お知らせ・絵文字・モデレーションログ・リレー・ユーザー管理・連合の一覧・meta/stats・`ap/get`・チャート |
| i | [i.mjs](../../scripts/regression/read-domains/i.mjs) | 自分の情報・通知・トークンとアプリ・お気に入り・いいね・レジストリ・サインイン履歴・Webhook |

領域は表の順にシードし（後の領域のシードが前の領域の一覧を変えることがあり、その影響は各モジュールのコメントと許可リストに書く）、
既読化などの副作用を持つ読み取りは全領域の後にまとめる。以下は第 1・第 2 段階（timelines）の詳細である。

- シード（[read-seed.mjs](../../scripts/regression/read-seed.mjs)）:
  - ユーザー: 閲覧者 2 人（`viewer2` だけ `showTimelineReplies`）、フォロワー・フォロー先・相互・無関係・ミュート中・
    ブロックしてくる側・ブロックした側、誰もフォローしない `lonely`、鍵アカウント（`viewer` は承認待ち、`viewer2` は承認済み）、
    投稿後に凍結したユーザー、リモート 2 ホスト（`viewer` は両方を、`viewer2` は片方をフォローし、リモートの Accept で成立させる。
    `viewer` は片方のホストをインスタンスミュート）。
  - 最初のノートより前に `viewer` のミュートワード（語と正規表現）を設定する（全ユーザー分が最初の投稿でキャッシュされる）。
  - `viewer` と `viewer2` がそれぞれリストとアンテナ（キーワードと作者指定）を持ち、メンバーと対象を一部重ねる。
    アンテナはノートより前に作り、キーワードを更新したアンテナと削除したアンテナも置く。
  - ノート: 各ユーザーの全 visibility と localOnly、他人宛・自分宛の返信、純 Renote、Renote の Renote、引用、本文なしの引用
    （添付だけ・投票だけ・CW だけ）、ミュート中・ブロックしてくる側・ミュート中ホスト・リモートのノートへの返信と Renote、
    `viewer` 自身の Renote と `viewer` のノートの Renote（純 Renote と引用の両方）、ミュートワード・正規表現に当たるノート、
    添付（画像・非画像・センシティブ・CW 付き画像）、投票、CW、followers のメンション、タグ付きの返信と引用、
    フォロー済み・未フォローのチャンネル投稿とチャンネル外 Renote、ミュートしたスレッドの根と返信のメンション、削除済みの返信。
  - 同じ所有者が同じバイト列を上げると既存のファイルが返るため、センシティブ画像は別の静止画にする（APNG は `image/apng` になる）。
    テキストの添付は中身から判定できず `application/octet-stream` になる。
- 行列（timelines 領域）:
  - `notes/timeline`・`hybrid-timeline`・`user-list-timeline`（2 リスト）・`local-timeline`・`global-timeline`・`users/notes`（8 人分）・
    `channels/timeline`（2 チャンネル）・`notes/search-by-tag`、最後に既読化を伴う `antennas/notes`（3 アンテナ）・`notes/mentions`。
  - boolean は「既定」「1 つずつ反転」「全 true」「全 false」（同じ実効値は 1 回）、`fileType`・`excludeNsfw`・タグ検索の
    `reply`/`renote`/`poll`・メンションの `visibility` は追加の組。
  - 既定の組は、日時カーソルを持つ API で 19 種、持たない API で 10 種のページングに、一覧に無い ID（削除済みのノートと、
    ミュートワードで隠れるノート）を `untilId`/`sinceId` にした 4 種を足す。4 件未満の一覧はカーソル無しの種類だけになる。
    既定以外の組は既定・`limit=1`・`untilId`・`sinceId`・`sinceId limit=1`。カーソルは同じ組の全件一覧から選ぶ。
  - シードの形の検査（問題はまとめて報告して失敗する）:
    - 4 件未満でカーソルを作れない一覧は、理由付きの許可リスト（`expectedShort`）に無ければ失敗する。逆に許可リストの一覧が 4 件以上になっても失敗する。
    - 既定以外のフラグの組は、どの閲覧者の一覧も変えないなら、理由付きの許可リスト（`expectedInert`）に無い限り失敗する。
    - `expectations` で、各シードの形が閲覧者の見え方を変えることを、その形だけが違う閲覧者の組で確かめる
      （例: ミュートワードのノートは `viewer` のホームに無く `viewer2` のホームにある）。golden master は何が起きても記録するため、
      効いていない形を基準に固定しないためである。
- 記録: ケースごとに `{ status, rows: [[別名, 行の digest]] }`、組み合わせごとに SQL クエリ数（下記）。シードの ID と作成時刻はシード上の役割名で別名にする。
  シードに無い ID が応答に出たら、出現順の自動採番はせずにその場で失敗する。
- 実行: `--variant normal`・`--variant planner`（`enable_seqscan`・`enable_bitmapscan`・`jit` を off）・`--variant timezone`（下記）が
  同じ [read-matrix-baseline.json](../../scripts/regression/read-matrix-baseline.json) と一致すること。CI の `read-matrix` ジョブで 3 つの変種を並列に、
  決定性のジョブで通常設定を 5 回（1 回ずつ別ジョブ）実行する。カバレッジは `patch-coverage` ジョブで変更行の判定に合算する（合算するのは通常・プランナー変種だけ）。

v12 の既知の不具合（修正を決めたもの以外は、行列で v12 の挙動として残す）:

- （修正済み）`AntennaService` は Redis のリスナーを `this` に束縛せずに登録していたため、プロセスがアンテナ一覧を一度読み込んだ後
  （最初のアカウント作成時の詳細な自己梱包で読み込まれる）に作ったアンテナには、再起動までノートが入らなかった。
  修正後は、アンテナはノートの投稿時に自然に集める。行列は、作成したアンテナ・キーワードを更新したアンテナが投稿を集めること、
  削除したアンテナが実行時エラーを出さないことを確かめる。修正で次の v12 の設計上の問題が表に出るが、承認された範囲外のため残している。
  - 最初のアンテナ一覧の読み込み中に作成イベントが届くと、同じアンテナがメモリ上で二重になり、ノートの登録と配信も二重になる
    （プロセスごとに一度だけの短い窓）。
  - グループの脱退・除外やアカウントの完全削除でアンテナがカスケード削除されても削除イベントが出ないため、
    メモリに残ったアンテナが再起動まで実行時エラーを出す。
- 認証済みユーザーはトークンごとに期限なしでキャッシュされ、`i/update` はそのキャッシュを更新しない。そのため API で変えた
  `showTimelineReplies` などは再起動までタイムラインに効かない。シードは `viewer2` の最初の認証より前に DB で設定する。
- 凍結したユーザーの既存ノートは、タイムラインと `users/notes` に表示され続ける（期待として固定している）。

行列はソースマップ付きのテスト用ビルドを使う。単独で実行する前に `node scripts/regression/build.mjs`
（または同じビルドで `yarn test:regression`）を実行しておく。

```sh
node scripts/regression/build.mjs
node scripts/regression/read-matrix.mjs --variant normal
node scripts/regression/read-matrix.mjs --variant planner
node scripts/regression/read-matrix.mjs --variant timezone
node scripts/regression/read-matrix.mjs --variant normal --record   # 候補を出力するだけで基準は上書きしない
```

未実装: 同時刻の群と aid の一周対策（いまのシードは同時刻の行を作らない。[gap-audit.md](gap-audit.md) の M19）、ActivityPub のコレクションのページング（M3）、`limit=0`/`101` の拒否のケース、入力スキーマからのパラメータの生成（spec は領域モジュールに手で書く）。
ストリーミングは別のゲート（[配信の行列](stream-matrix.md)）として実装済み。
以下の「構成」以降は設計時の記述を含む。実装と食い違う箇所は、この段落と注記を正とする。

## 構成

- `scripts/regression/read-domains/<領域>.mjs`: 領域ごとに `specs(seed)`・`expectations`・`expectedShort`・`expectedInert`
  と、必要なら追加のシード `seed(f, o, base)` を持つ。`read-matrix.mjs` が領域を順に合成し、副作用のある読み取り（`settle`）は
  全領域の後にまとめる。
- `read-matrix-cases.mjs` の `orderTies(rows, keyOf)` は、並び替えキーが一意でない API で同じキーの連続区間だけを別名順に並べ直す。
  `unordered(rows)` は `ORDER BY` の無い API を集合として比べる。

- `scripts/regression/read-matrix.mjs`: 独立した fixture（専用 DB・アプリプロセス・出力先）で、シード → 行列 → 比較を行う。
  既存の `run.mjs` の観測（アカウント数・タイムライン・DB 行）を汚さないため、同じアプリには入れない。
- 変種ごとに実行する（設計時は 2 回。のちに `timezone` を足して 3 変種になった。上の「実行」を参照）。
  1. 通常のプランナー設定。
  2. `ALTER DATABASE ... SET enable_seqscan = off` を migration 後・アプリ起動前に設定。小さなシードでは
     planner が新しいインデックスを使わないため、インデックス経路でも同じ結果になることをこちらで確認する。
  いずれも同じ基準 `scripts/regression/read-matrix-baseline.json` と完全一致しなければ失敗する。
- 実行ごとの V8 カバレッジを出し、変更行カバレッジは回帰・連合・行列のカバレッジを合算して判定する。
- 決定性ジョブの繰り返しには通常設定の行列だけを入れる。プランナー変種は push ごとに 1 回。

## シード（決定的）

API と署名付き inbox だけで作る（DB 直接挿入はリモート Actor の鍵登録と、上記の不具合で API から効かない
`viewer2` の `showTimelineReplies` のみ）。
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
  - リモートノートの `published` を一部同一にして `createdAt` が同時刻の行を作る（未実装。M19）。
  - NULL を含む列（`replyId`/`renoteId`/`channelId`/`userHost`/`fileIds` 空配列）の組み合わせ。

## 行列

対象: 在庫で `mutates=false` かつ一覧/単体/集計を返し、外部サービス不要のもの。チャートは既存どおり形状のみ。
localOnly ノートが AP で拒否されることを確認する（`ap/get`、admin ドメイン）。ActivityPub の outbox・followers・following・featured のページングは設計にあったが未実装（[gap-audit.md](gap-audit.md) の M3）。
閲覧者: 匿名・本人・フォロワー・無関係・ミュート中・ブロック中・管理者のうち、その API の認証要件で意味のあるもの。

パラメータは API の入力スキーマから生成する。

- 参照 ID（`userId`, `noteId`, `listId`, `antennaId`, `channelId`, `clipId`, `groupId`, `tag`, `query` 等）はシードの候補表から。
- boolean と enum は、ノート系タイムライン（約 10 API）だけ「既定」「1 つずつ反転」「全て true」「全て false」。
  その他の API は既定とページング 3 種程度に絞る。
- ページング: 既定・`limit=1`・`limit=3`・`limit=100`・`limit=0`/`101`（拒否。未実装）、`offset`、既定応答から選んだ `untilId`・`sinceId`・両方、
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
（以下は設計。同時刻の群が未実装のため、この対策も未実装。）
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

- `probe-hooks` は `x-regression-request` ヘッダ付きの HTTP リクエストを `AsyncLocalStorage` の文脈で処理し、
  その文脈で発行された pg クエリを数える（応答後に続く処理と、そのリクエストが仕掛けたタイマーも含む）。
  起動時からのインターバルやキューのジョブはこの文脈の外で動くため数えない。
  fixture の `f.queries(id)` が IPC で件数を読む（1 回だけ）。読んだ後にそのリクエストの文脈でクエリが来たら、
  黙って捨てずに実行時エラー（`lateQuery`）として記録し、比較を失敗させる。アプリのコードには手を入れない。
- 組み合わせ（エンドポイント × 閲覧者 × フラグ）ごとに全件一覧（`limit=100`）を 2 回読み、**2 回目**の件数を
  `<組み合わせ> queries` として記録する（初回はキャッシュの状態とケース順に依存する）。行数が最大の読み取りなので、
  行数に比例して増えるクエリ（N+1）も件数に出る。2 回の応答が同じであることも確かめる。ページングの各ケースでは数えない。
  2 回目はキャッシュの効いた経路だけを数えるため、キャッシュ越しの参照（カスタム絵文字・リモートのインスタンス情報）の増減は出ない。
- 既読化を伴う `antennas/notes`・`notes/mentions` は既読化の書き込みを 1 回目だけ行うため、1 回目の件数も
  `<組み合わせ> first queries` として記録する（ケースの順序は固定なので決定的）。
- 通知・未読・アンテナ・メッセージは 2 秒後の遅延処理を持つため、シード後 2.5 秒以上待ってから行列を始める。
- 時刻で切れるキャッシュ（meta の 5 分更新、チャートの 20 分保存、TypeORM の Redis クエリキャッシュを使う `stats`・`hashtags/trend`）
  を持つ API は件数の対象外にする（`countQueries: false`）。既読化を伴う `antennas/notes`・`notes/mentions`・`i/notifications` は、
  既読化の中でアンテナを当て直し、`AntennaService` の 5 分で切れるブロック一覧のキャッシュを通るため、件数を記録しない
  （5 回の決定性実行で 25〜27 本に揺れた）。2 回の応答が同じであることは確かめる。
- シードが作るファイルの URL（webpublic を含む）はすべて DB から引いて別名にする。別名の無いストレージの URL が応答に出たら失敗する。
- 件数は他の観測と同じく基準と完全一致で比べる。増加は失敗とし、同じレビューで基準を更新した場合だけ認める
  （依存更新や正当な分割で増えることがある）。減少は最適化の成果として、確認のうえ基準を更新する。

### タイムゾーンの変種

`--variant timezone` は、アプリのプロセス（`TZ`）とデータベースのセッション（`ALTER DATABASE ... SET timezone`）を
`Pacific/Kiritimati`（UTC+14）にして、同じ基準と完全一致することを確かめる。日付の境界をどちらかで計算する読み取りがあれば
ここで差が出る（いまの行列では差は無い）。クライアント側のロケールとタイムゾーンは画面の行列（[screen-matrix.md](screen-matrix.md)）が扱う。
CI の `read-matrix` ジョブで通常・プランナー変種と並列に実行する。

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
7. ストリーミング（home/local/hybrid/global/antenna/userList/channel）の配送行列は別のゲートとして作る（実装済み。[配信の行列](stream-matrix.md)）。

1〜7 は実装済み。ただし 3 のパラメータは入力スキーマから生成しておらず、領域モジュール（`read-domains/*.mjs`）に手で書いた spec から、ページングとフラグの変種だけを生成している。
