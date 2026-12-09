<!-- 2026-12-08 のギャップ監査（7 観点の監査、各ギャップの反証、網羅性の批評、統合）の結果。作業項目が終わるたびに更新する。 -->

# Phase 1 完了に向けた追加作業計画（behavior gate のギャップ対応）

宛先: プロジェクトオーナー
対象ブランチ: v12-mod-maintain
入力: 検証済みギャップ 80 件（重複を含む）と、低優先・対象外 26 件。入力にない新しいギャップは足していません。重複しているものは 1 つの作業項目にまとめ、元の id をすべて併記しています。

---

## 0. 作業項目の状態（2026-12-09 時点）

作業項目に手を付けたら、この表の状態とメモを同じコミットで更新する。オーナーの判断は [decisions.md](decisions.md) に記録する。
2026-12-08 にオーナーが「今すぐできるものを進める」と決めたため、Phase 1 を閉じる前に「今すぐ可」の Phase 2 の作業を並行して進めている（1 章の表を参照）。

| 項目 | 状態 | メモ |
| --- | --- | --- |
| P0 本番構成の確認 | 一部済み | PostgreSQL 18 と、インデックスの適用方法（通常の `CREATE INDEX` をメンテナンス時間に）が決まった（2026-12-09、[indexes.md](indexes.md)）。オブジェクトストレージ、media proxy、Redis、クラスタは未確認。結果は [status.md](status.md) の「本番構成」に書く。 |
| I1 HTTP 観測の基盤 | 未着手 | |
| H1〜H4 | 未着手 | |
| M1〜M20 | 未着手 | M19 の前提（本番の PG メジャー）だけは P0 で分かった。インデックスの追加は、手元の大きめの合成データ（数十万〜数百万行）でのベンチと EXPLAIN を [indexes.md](indexes.md) に添えて進めている。本番規模の EXPLAIN はまだ無い。 |
| C1〜C5 | 未着手 | |
| 低優先（C6 を含む 6 件） | 未着手 | |
| オーナーの判断（1 章の 1〜5） | 1 は一部済み。4 の 1 つ目（read-matrix.md の訂正）は済み。ほかは未回答 | 状況は [status.md](status.md) の「判断待ち」。3 のうち FEED-EMPTY は v12-defects.md に既にある（「各所の `findOneByOrFail` など」の行）。 |

1 章の「今すぐ可」「条件付きで今すぐ可」の作業の結果:

- 依存契約で固定済みのパッケージ: date-fns を 4.4.0 に更新した。qrcode・rxjs・hpagent・unzipper は最新版。is-svg と ip-cidr は挙動が変わるため見送り、archiver は後回し（[dependency-updates-2026-12.md](dependency-updates-2026-12.md)）。
- 非一意インデックスとクエリの書き換え: 5 本のインデックスと 3 か所の書き換えを入れた。見送った候補と判断待ちの候補もある（[indexes.md](indexes.md)）。
  - 条件 (2) の本番規模の EXPLAIN は無く、手元の合成データのベンチで代えている。本番に適用する前に本番規模で確かめる。
  - 0f3234b は書き込みの経路（既読化、収集後の通知）の未読判定も書き換えている。1 章の表では書き込み側の SQL は「待つ」だが、変更前に書き込みの行列で未読のフラグとイベントを固定し（4ec1f92）、オーナーの許可（2026-12-09）を得て入れた。

---

## 1. 結論

**今のゲートで、Phase 2 の全種類の作業を並行して始めるのはまだ早いです。**

ゲートは読み取り API の結果、クエリ数、プランナー変種、スキーマのインデックス差分（scenarios.mjs:210-211）、それに一部の依存契約（dependency-contracts.mjs）については十分に固定できています。一方で次のものは固定できていません。

- HTTP ヘッダー
- 配信されるペイロード
- ドライブの派生画像
- オブジェクトストレージ
- クライアントの操作
- ジョブのオプション
- チャートの値

これらの穴は、パッケージ更新や Koa から Fastify への移行で黙って壊れる箇所と重なっています。

**Phase 1 を閉じる条件の提案**

- 2 章の P0（本番構成の確認）と I1（HTTP 観測の基盤）が終わっていること。
- H1〜H4（high）が終わっていること。
- 各 Phase 2 作業の「待つ」欄に挙げた規模 S の項目が終わっていること。

規模 M・L の残りは、Phase 2 と並行して、対応する作業種別の着手前に入れます。

### Phase 2 の作業種別ごとの着手可否

| Phase 2 の作業 | 判定 | 着手前に必要な作業項目 |
|---|---|---|
| dependency-contracts で固定済みのパッケージ（qrcode, ip-cidr, is-svg, date-fns, rxjs, hpagent, archiver/unzipper）の更新 | **今すぐ可** | なし。固定ベクターとアプリ側の観測がある。 |
| 非一意インデックスの追加 | **条件付きで今すぐ可** | 条件は 3 つ。(1) 一意インデックスには触れない（M10 の uniques ガードができるまで）。(2) 本番規模での EXPLAIN をレビューの証拠として添付する（M19）。(3) 本番の PG メジャーを確認する（P0）。インデックスの差分は baseline の 'database schema indexes' で検出される。 |
| 読み取り側の SQL 最適化 | **条件付きで今すぐ可** | 対象は read matrix が固定しているエンドポイントだけ（結果、クエリ数、planner 変種が固定済み）。チャート（M15）、配送先クエリ（M5）、ブロック判定（M17）、ドライブ使用量と容量（M16b）、featured（H1）、日時カーソルの同時刻（M19）、meta によるタイムライン無効化（M17）は除く。書き込み側の SQL は待つ。 |
| TypeORM / pg の更新 | 待つ | M10（重複キー判定の単体テスト、S）、H1、M15、M13 |
| Redis / ioredis / Bull の更新、BullMQ への移行 | 待つ | M14、M13（Redis のキー配置と凍結状態）、M6、M11（レート制限）。BullMQ に移る場合は、さらに drain・移行手順の文書化が要る（4 章）。 |
| Node の更新 | 待つ | M20 の re2 契約（S）、M6 の blockedHosts（punycode）、M7 の署名の相互運用、M14 のクラスター起動スモーク |
| sharp / libvips の更新 | 待つ | H2、M16a |
| Koa のプラグイン群の更新、Fastify への移行 | 待つ（最後に回す） | I1、M1、M2、M3、H2、M16a、M18 |
| Vue / Vite / rolldown の更新 | 待つ | H4、C1〜C6 |
| got / node-fetch から undici への移行 | 待つ | M6、M16b、M9 |
| jsdom / parse5 / mfm-js の更新 | 待つ | M4（単体のゴールデン、S）。jsdom は M9 も。dependency-contracts の jsdom 契約だけでは MfmService の出力を守れない。 |
| aws-sdk v2 から v3 への移行 | P0 で決める | 本番がオブジェクトストレージを使っているなら H3。使っていないなら、H3 を対象外にして移行は見送る。 |
| nodemailer / multer / speakeasy / bcryptjs / http-signature / deep-email-validator / cbor / twemoji / pureimage | 待つ | それぞれ M12、M16b、M11/M13、M7、M12、M11、C3、M2 |
| 承認済みのセキュリティ修正（オーナーが修正を承認したもの。2026-12-09 時点で承認済みのものは無い） | 修正ごとに判断 | 原則として、修正前のビルドで現状の挙動を固定してから修正する。GHSA-2m5x（TOTP）は M11・M13、GHSA-9fj2 / GHSA-38w6（bull-board）は M18、GHSA-gq5q（media proxy の UA）は M16a、GHSA-gmq6（AiScript の Mk:api）は C4。GHSA-9fj2 は [影響確認](advisory-impact-2026-10-28.md) で非該当と判定済みで、M18 は bull-board の認可の回帰を防ぐために残す。 |

### オーナーの判断が必要な事項（作業開始前）

回答の状況は [status.md](status.md) の「判断待ち」、回答の内容は [decisions.md](decisions.md) にある。以下は 2026-12-08 時点の問いの原文。

1. **P0 の本番構成**（2 章）。H3、M16a、M19、M13 の規模と、対象外にするかどうかが決まる。
2. **固定済みのはずが、既に更新後の挙動になっているもの。** 基準を取る前に、v12 の挙動に戻すか、差として受け入れるかを決める必要がある。
   - nodemailer：6.7.8 から 10.2.1 に更新済み。97f7e33 より前のビルドで SMTP の基準を取るか、10.x の挙動を固定すると明記するか（M12）。
   - Vite 8：ベンダープレフィックスが既に落ちているかを 9a1ec07^ との比較で確認する（C6）。
   - multer 2.5.0：UTF-8 のファイル名が文字化けするかを確認する。文字化けするなら v12-defects に記録するか、defParamCharset で戻すか（M16b）。
3. **v12-defects.md に足す既知の不具合**（現状の値として固定する）。
   - 見えないノートへのリアクションが 400 ではなく 500 になる。
   - ノートが 0 件のユーザーのフィードが 500 になる（FEED-EMPTY）。
   - channels/update で bannerId=null を渡しても何も変わらない。
   - 使用済みのメールアドレスでも pending の signup ができる。
   - 不正なトークンでのストリーム接続が応答されないまま、unhandled rejection になる。
   - ファイルの 404 の本文に絶対パスが出る可能性（確認してから記録する）。
   - リモートのブロック対象ホストの 451 が、ただのオブジェクトとして投げられて再試行され続ける（既に記載があるなら参照する）。
   - lc_messages に依存して壊れうること。
4. **ドキュメントとテストの訂正。**
   - read-matrix.md（「行列」の節の AP コレクションの記述） は AP コレクションのページングを網羅済みと書いているが、実際には未実装。（2026-12-09 に未実装と明記した）
   - write-matrix.md:27 と regression-testing.md（「残る範囲と限界」の表） の除外理由のうち、リレー、オブジェクトストレージ、チャートの cron 競合は根拠が弱い。各作業項目が終わったら更新する。
   - 実行されていない packages/backend/test/tests/mfm.ts を削除するか、M4 に置き換える。
   - test/_e2e/endpoints.ts:231 の古い期待値を整理する。
5. **write matrix の fixture の maxFileSize。** 提案ごとに値が食い違っている（2 MiB、256 KiB、8 MB 超の multipart）。そこでハーネスに maxFileSize のオプションを足し、上限系のシナリオ（M16b）は専用の fixture で 256 KiB にする。既存の fixture のうち最大の観測済みアップロードは account.mjs:410 の 50001 バイトなので、この値で問題ない。H3 の 8 MB 超の multipart は、既定値の fixture 側で行う。

---

## 2. 優先度順の追加作業

規模は S（1 日程度）、M（数日）、L（1 週間以上）です。入力の effort 欄と提案本文が食い違う場合は、本文から見積もり直し、その旨を書いています。

### 前提・基盤

**P0 本番構成の確認**（S、コード変更なし）
- 目的: 対象外にするかどうかと、規模を決める。
- 確認する項目（秘密情報を除き、構造だけ）:
  - meta.useObjectStorage と S3 のエンドポイント形式（path-style かどうか）
  - proxyRemoteFiles と mediaProxy
  - cacheRemoteFiles
  - PG と Redis のメジャーバージョン
  - redis.prefix を明示しているか
  - クラスタリングと worker 数
- これで決まること: H3 を high にするか対象外にするか、H2 の設定変種（remote-file-proxy-config-variant (3)）、M19（service-version-matrix）、M13 の既定 prefix。
- 依存: なし

**I1 HTTP 観測の基盤**（S）
- id: http-observation-headers のツール部分、ap-get-endpoints-headers (a)
- 決定: `o.http(name, path, expected, options)` に、オプトインで次を足す。既存の基準は変えない。
  - `headers`: 許可リスト。cache-control, content-type, content-disposition, content-security-policy, x-frame-options, vary, location, access-control-*, x-content-type-options
  - `headerNames`: date / connection / keep-alive / transfer-encoding を除いた、全ヘッダー名のソート済み一覧
  - `redirect: 'manual'`
  - `body: 'sha256' | 'none' | fn`
  - etag / last-modified / content-length は有無だけを記録する。
  - ハッシュ付きの asset 名は `<asset:name.ext>` に正規化する。
- 既存の AP と webfinger の観測にはヘッダーを付け、基準を一度だけ意図して更新する。
- 依存: なし。M1〜M3、H2、M16a、M18 が前提にしている。

### High

**H1 リモートのピン留めノート（featured）**（M。入力の effort は S だが、提案 A〜C の合計は M）
- id: pinned-notes-federation
- 目的: ApPersonService.ts:575-592 の await されない insert を守る。TypeORM や pg を更新するとコミットとの順序が変わり、ピン留めが消えるおそれがある。
- suite と観測:
  - (A) write matrix の social ドメイン。loopback の actor に featured のコレクションを持たせる（Note 6 件と Article 1 件で、Note だけ・先頭 5 件の制限を固定する）。createPerson と federation/update-remote-user の両方の経路で動かす。kit.until でポーリングし、次を記録する。
    - user_note_pining の行（id 順）
    - users/show の pinnedNoteIds
    - loopback へのリクエスト
    - runtimeErrors
  - 続けてコレクションを 2 件・逆順に差し替える。さらに Add と Remove について、重複・5 件の上限・target の違い・他人のノートの各ケースを記録する。
  - (B) i/pin と i/unpin の Add / Remove の配送を、kit.deliveries で記録する。
  - (C) scenarios.mjs で /users/:id/collections/featured の本文と順序、未知のユーザー・リモートユーザーの 404 を記録する。
  - (D) 任意。連合試験でピン留めの伝播を確認する。
- 依存: I1（C のヘッダー）

**H2 ドライブのファイル配信と派生画像**（M）
- id: drive-file-serving-headers、drive-derivative-image-content、remote-file-link-mode、remote-file-proxy-config-variant
- 目的: stored XSS の防御（browsersafe による octet-stream への降格、CSP、CORS）と、サムネイル・webpublic の中身（形式、寸法、向き、EXIF と GPS の除去）を固定する。
- suite と観測:
  - write matrix の social ドメインに「file serving」シナリオを足す（social.mjs:350 付近）。
    - アップロードするもの: 日本語名の PNG、SVG、rotate.jpg、GIF、PDF、XML の html、テキスト。
    - 取得するもの: url、thumbnailUrl、webpublicUrl、別ルートの `/:key/(.*)`、Range 付き、Origin 付き、未知のキー。
    - 記録するもの: 許可リストのヘッダー。元ファイルは sha256、派生ファイルは形式と寸法のメタデータ（バイト列は記録しない）。404 の本文は `<root>` に正規化する。
  - read matrix の drive ドメインに「派生画像の事実」を足す。純 JS でヘッダーを解析し（png-text.mjs の延長）、次を記録する。
    - 形式、寸法、メタデータのチャンクの有無、Orientation、アルファ
    - 追加する入力: GPS 付きの向き 6 の JPEG、eXIf 付きの PNG（DriveService.ts:310 の分岐）、幅 2049 以上の PNG、静止画の WebP
  - 向きの正しさは寸法だけでは分からない。4 象限で色の違う fixture を screen-matrix の Chromium の canvas でデコードし、四隅の色を許容差つきで記録する。
  - 期限切れでリンクに戻った行（admin.mjs:887-908 の clean-remote-files の後）に GET /files/<key> を 3 種類送る。上流が 404 / 500 を返す場合、SVG から PNG への変換も記録する。設定の変更は不要。
  - cacheRemoteFiles=false でリンクファイルを作るケースは M7 にまとめる。
- 依存: I1

**H3 オブジェクトストレージ**（M。P0 で使っていないと分かれば対象外）
- id: object-storage-path、object-storage-upload-and-delete-jobs
- 目的: aws-sdk v2（サポート終了）から v3 への移行で、キー、URL、ContentType / Cache-Control / Content-Disposition / ACL、削除ジョブが黙って変わるのを防ぐ。
- suite と観測: write matrix に新しい `storage` ドメインを作る。
  - loopback で path-style の S3 の代役を立てる（PUT / DELETE / multipart、500 のモードも）。withMeta で useObjectStorage を有効にする。
  - アップロードするもの: PNG、apng、拡張子のないファイル、テキスト、非 ASCII 名、8 MB 超、uploadFromUrl。
  - 記録するもの: メソッド、別名に置き換えたパス、許可リストのヘッダー、ヘッダー名の一覧、本文の md5、drive_file の URL と鍵の形。
  - 削除の経路: deleteFile ジョブ（capture して release）、同期削除、clean-remote-files。
  - 500 のときの挙動も記録する。
  - baseUrl と port の変種も足す。
- 依存: P0。write-matrix.md:27 の除外を削除する。

**H4 クライアントのオーバーレイ（ポップアップ・メニュー・ダイアログ）**（S と M）
- id: client-overlays-never-opened
- 目的: Vue の Transition や async component の変更、CSS の注入順の変更、Font Awesome 7 でのアイコン名の変更が、静的な画面には出ないまま起きるのを防ぐ。
- suite と観測（screen matrix）:
  - (A) **最初にやる（S）**: アイコンの一覧。packages/client/src から `fa[srb]? fa-*` を抽出し、隠した `<i>` を並べて、それぞれの `::before` content、font-family、font-weight を記録する。
  - (B) 操作の一覧（M）。(view, 画面, 操作, 準備完了のセレクター, 閉じる操作) の組で定義する。
    - 対象: 投稿フォームのモーダル、公開範囲のピッカー、ノートのメニュー（他人・自分）、リアクションピッカー、Renote のメニュー、削除の確認、ドライブのコンテキストメニュー、モバイルのドロワー
    - ホットキーの p と m
    - 閉じた後に `.qzhlnise` が残らないことも記録する。
    - ホバーのプレビューとトーストはタイマーに依存するので後回し。
- 依存: なし。screen-ab にも同じ操作を追加する。

### Medium（Phase 2 の着手を止めているもの）

**M1 API の転送層（CORS、キャッシュ、ルーティング、本文の解析）**（S〜M）
- id: api-cors-cache-headers、api-routing-body-parsing、api-transport-layer
- 目的: Koa から Fastify への移行、koa-bodyparser、@koa/cors、@koa/router の更新を守る。
- suite と観測: 回帰ハーネスに `api-transport` ブロックを足す。Observations.api は変更しない（約 1240 件の基準が書き換わるため）。固定の Origin を付け、許可リストのヘッダーを記録する。ケースは次のとおり。
  - preflight の OPTIONS（notes/create、signin、drive/files/create）と、Request-Method なしの OPTIONS
  - 200、204、各 ApiError、ctx.throw の経路（ACAO が残るか）
  - 未知の API（POST と GET）、GET で 405
  - signin の ACAO が config.url になり、Allow-Credentials が付くこと
  - 匿名の GET で `public, max-age` が付き、i を付けると private になること。`limit=abc` の INVALID_PARAM（info.reason まで記録する）
  - 下線のエイリアス（無効なトークンで 403、GET で 405、allowGet のエイリアスで 200）
  - 本文の形: text/plain の JSON、空、壊れた JSON、`[]`、1 MiB+1 バイトで 413（i/registry/set に書き込まれないことも）
  - /api/v1/instance/peers
- 対象外: 429、500
- 依存: なし（専用の fetch を使う）

**M2 Web 層の HTML とヘッダー（SSR の head、フィード、アバター、/streaming）**（M）
- id: ssr-html-head、html-shell-and-ssr-head、user-feeds、identicon-avatar、content-negotiation-vary、streaming-handshake、static-and-misc-pages
- 目的: noindex（プライバシー）、og:description への CW の漏れ、AP の alternate、Cache-Control と X-Frame-Options、Accept による振り分けと Vary、フィード、ストリームの接続時の拒否を固定する。
- suite と観測:
  - 回帰ハーネスに `o.page()` を足す。head の title / meta / link を順序つきで記録し、asset と version はマスクし、jsdom は使わない。
    - 対象の画面: /、/notes の各公開範囲と CW・純 Renote・返信、/@user（noCrawle あり・なし）、/users/:id の 302、/_info_card_、manifest、robots、sw.js、twemoji、/streaming の 503
    - noindex と CW については明示的な assert も置く。
  - screen-matrix の seed から、page / clip / gallery / channel / リモートユーザーの SSR を fetch で記録する。
  - Accept の約 25 通りの組み合わせについて、status、content-type、vary、location、本文の種類を記録する（fetch-resource.ts から移植する）。
  - フィード（.rss / .atom / .json）は read matrix の admin ドメインで、日時をマスクした本文全体を記録する。ノート 0 件の 500 も固定する。
  - /identicon は固定 seed の画素署名（RGBA の sha256 ではなく、5x5 のグリッドと角の色）で記録する。/avatar の 302 も記録する。
  - stream-matrix に接続時のブロックを足す: 凍結ユーザーは 400、凍結すると接続が切れる、不正なトークン（現状の挙動を固定）、`ping` に `pong`、/streaming への HTTP の GET。
- 依存: I1

**M3 AP の GET とディスカバリー（コレクションのページング、WebFinger、NodeInfo、host-meta）**（M）
- id: ap-get-endpoints-headers (b)〜(d)、discovery-endpoints、wellknown-nodeinfo
- 目的: TypeORM や SQL の変更でフォロー一覧や outbox のページと next リンクが変わるのを防ぐ。Koa ルーターの更新で .well-known の CORS や 404 が SPA に落ちるのを防ぐ。
- suite と観測:
  - read matrix の users ドメインに、followers / following の page=true を足す。pop のフォロワーを 11 人以上にして、next を最後まで辿る。ffVisibility による 403、outbox の prev / until と両方指定での 400、純 Renote の Announce、featured も足す。planner 変種でも回す。
  - 回帰ハーネスに次を足す。
    - NodeInfo を 2.1 → 2.0 → 2.1 の順に取得する（repository が消える v12 の癖を固定する）。
    - WebFinger の各形式、422 / 400 / 404、XRD、host-meta、OPTIONS で 204、未知の .well-known で 404。
    - /@user の AP 表現、リモートノートへの 302、publickey / emojis / likes のスモーク。
- 対象外: isSelfHost の 500
- 依存: I1。read-matrix.md（「行列」の節の AP コレクションの記述） を訂正する。

**M4 MFM と HTML の変換**（単体は S、エンドツーエンドを含めて M）
- id: mfm-html-conversion（連合側とコアサービス側の 2 件）
- 目的: jsdom、parse5、mfm-js の更新で、送る content・summary と、Mastodon から受け取ったノートの text が変わるのを防ぐ。
- suite と観測:
  - packages/backend/test/unit/MfmService.ts を新設する。`new MfmService({url} as Config)` で作り、ゴールデン JSON と完全一致で比べる。
    - toHtml: MFM の全ノード種別、ローカル・リモートのメンション、`<br>`、`RE:`、null
    - fromHtml: 全分岐と、Mastodon の h-card、invisible span、`<br>\n`、エンティティ
    - 期待値は変更前のビルドで生成する。
  - dependency-contracts に mfm-js の parse 結果を足す。
  - エンドツーエンドでは次の 2 つを足す。
    - scenarios.mjs: リッチな MFM のノートと description の AP 表現
    - write matrix / inbox.mjs: source のない Mastodon 形式のノートと、PropertyValue の HTML
  - 送る Create の配送は M5 で記録する。
- 依存: なし。dead test/tests/mfm.ts の扱いを決める。

**M5 送るアクティビティのペイロードと配送先**（L）
- id: outbound-delivery-payloads、unsuspend-undo-delete
- 目的: ApDeliverManagerService の配送先クエリ（DISTINCT と sharedInbox）の SQL 最適化から守る。レンダラーや jsdom の変更で cc / tag / sensitive が変わるのも防ぐ。
- suite と観測:
  - (1) S: scenarios.mjs に AP の GET を足す。リモートとローカルのメンション、カスタム絵文字、リモートノートの引用と返信、/likes/:id。
  - (2) L: write matrix に `federation-out` ドメインを新設する。
    - フォロワーの構成: 共有 inbox を持つ 2 人、sharedInbox が NULL の 1 人、別ホストの 1 人。メンション先は、フォロワーと同じホストの M1 と、別ホストの M2。
    - 操作: 公開範囲ごとの作成、localOnly（配送 0 件）、返信、引用、削除、リアクションと取り消し、i/update、投票、ブロックとその解除、メッセージ、凍結の解除（Undo Delete）
    - 記録: kit.deliveries で {to、@context を除いた content} をソートし、inbox の集合を完全一致で比べる。
  - 連合試験の wire ログの差分は取らない（タイミングに依存するため）。
- 依存: M4（content が安定していること）

**M6 配送と受信の失敗の分類、ブロックしたホスト、Webhook の失敗**（M）
- id: delivery-outcome-instance-gates、retry-and-failure-outcomes
- 目的: got / node-fetch から undici に移ったときの StatusError の契約（4xx は再試行しない、5xx は再試行する）、blockedHosts のゲート（Node の punycode を含む）、Webhook の latestStatus を守る。
- suite と観測（write matrix）。ジョブはアプリに積ませて capture し、inject は使わない。
  - 受信:
    - blockedHosts の Follow が 'Blocked request' になること
    - 署名者のホストと id のホストが違う場合
    - ブロックしたホストの LD 署名者
    - 未知の actor の 410 / 500 / 閉じたポート
    - publicKey のない actor
    - 未対応の LD 署名の種類
    - 遅延した inbox ジョブの admin/queue/inbox-delayed の値
  - 配送:
    - 404 / 410 は completed になり、isNotResponding が立つ
    - 500 は delayed になり、apBackoff の時間窓が [60s, 72s] と [180s, 216s] に入る
    - blockedHosts は 'skip (blocked)'。ポートなしのホスト名では一致しない v12 の癖も固定する。
    - ブロックしたホストの対象を Announce した場合
  - Webhook: 500 / 404 / 閉じたポートのそれぞれで、latestStatus、試行回数、removeOnFail を記録する。
- 決定: 凍結したホストへの 'skip (suspended)' は、1 時間のプロセス内キャッシュのせいで結果が実行順に依存するので、ゲートでは対象外にする（3 章）。
- 依存: M14 の opts の記録

**M7 受信のアクティビティ、ノートの変種、署名の相互運用**（M〜L）
- id: inbound-activity-handlers、inbound-note-variants、inbound-http-signature-interop
- 目的: Ajv や検証の締め付け、TypeORM、http-signature の置き換えで、Mastodon や GoToSocial からの受信が黙って落ちるのを防ぐ。
- suite と観測:
  - write matrix の social ドメイン:
    - ブロック: 保留中の申請がある状態でのブロック、リモートからの Block / Undo Block
    - Renote の取り消しと、リモートのアカウント削除（Delete の object が文字列）
    - リモートとのメッセージ（Create / Read / Delete）
    - 引用: ok、quoteUrl だけ、未取得のノートを取りに行く場合、permerror（loopback の 404 か tag:）、temperror（503）
    - summary が '' のとき cw が null になること、本文のソースの優先順位
    - 絵文字の更新
    - cacheRemoteFiles=false でのリンクファイル作成と、md5 一致での URL 書き換え
    - なりすましの拒否（id、publicKey、attributedTo のホスト不一致）
    - 宛先が空の場合の公開範囲
  - 回帰ハーネスの inbox.mjs: ライブラリを使わない署名器で、hs2019、algorithm の省略、Mastodon のヘッダー集合、(created)、PKCS#1、4096 ビット、Date の ±240 秒と ±400 秒を送る。parseRequest だけでなく worker の検証も通るよう、単体テストではなくハーネスに置く。
- 依存: なし

**M8 リレーと LD 署名**（S〜M）
- id: relay-ld-signature
- 目的: jsonld や rdf-canonize の更新は、署名と検証が同じビルドなので左右対称に壊れ、ゲートでは見えない。これを固定ベクターで捕まえる。
- suite と観測:
  - 単体テスト ld-signature-vectors.ts: 固定の鍵と文書で normalize と verifyData の文字列を固定する。可能なら独立した実装（Mastodon の Ruby など）で作った署名ベクターも入れる。
  - write matrix の admin ドメイン: リレーの Accept / Reject による状態遷移。
  - 回帰ハーネス（DB は新規）: リレーが accepted になった後の公開配送。署名は nonce と値をマスクする。
- 依存: なし。write-matrix.md:27 と regression-testing.md（「残る範囲と限界」の表） を更新する。

**M9 リモートユーザーの解決とインスタンスのメタデータ**（M）
- id: webfinger-acct-resolution、instance-metadata-fetch、instance-metadata-html-fallback
- 目的: got / undici、jsdom、tinycolor の更新でインスタンスティッカーが変わったり、`@user@host` の解決や初回メンションが失敗したりするのを防ぐ。
- suite と観測:
  - write matrix（ネットワークなし）: acct での users/show（キャッシュ済み、大文字小文字、自ホスト、未知）、lastFetchedAt を 2 日前にしたときの一度だけの失敗、未知の相手を含む notes/create の mentions。
  - 連合試験（inline の assert、連合の基準はまだない）:
    - beta に name、themeColor の短縮形、相対の iconUrl を設定し、gamma は既定のままにする。instance の行と users/show の instance を完全一致で比べる。
    - acct の解決と、uri の修復。
    - gamma の proxy の変種スイッチで、HTML のフォールバック（apple-touch-icon、og:title、favicon.ico）を確認する。
- 依存: なし

**M10 DB 制約・重複キー・トランザクション**（S〜M）
- id: duplicate-key-error-paths、duplicate-key-error-detection、duplicate-key-paths-untested、unique-index-policy、transaction-rollback-unobserved、reaction-input-normalization
- 目的: isDuplicateKeyValueError はメッセージの接頭辞で判定しているので、TypeORM や pg の更新でエラーメッセージの形が変わると壊れる。一意インデックスの意味の変化、ロールバックの欠落（中途半端なリモートユーザーが残る）も防ぐ。
- suite と観測:
  - **最初にやる（S）**: 単体テスト。pg-protocol の DatabaseError から QueryFailedError を作り、判定が真になること（外部キー違反では偽）を確かめる。これで 5 か所の呼び出し元をまとめて守れる。
  - frozen-schema.json に `uniques` の節を足す。表、キー、述語、nulls not distinct を記録し、schemaDrift の対象にする。インデックス名の変更や非一意インデックスの追加は許し、一意性の意味が変わったら失敗させる。
  - write matrix の social ドメイン:
    - リアクション: 同じものを 2 回（ALREADY_REACTED）、別のものに付け替え、削除を 2 回（NOT_REACTED）
    - リモートの Like の再送
    - リモートからの Follow の再送（行・カウンター・通知が 1 つのまま、Accept は送り直す）
    - 別名 URL の actor のフォールバック
    - リアクション入力の正規化の表: ハートに異体字セレクター（FE0F）を付けたもの、肌の色、ZWJ の連なり、国旗、キーキャップ、Unicode 14 の絵文字、文字の後ろに付いた絵文字、like / love、未知のカスタム絵文字（Star の設定の有無）、ブロック時、見えないノート
    - ロールバック: 129 文字の選択肢を持つリモートの Question、129 文字の住所を持つ actor、keyId を使い回す actor。行数が 0 のままであることを記録する。
  - 任意: 書き込み系のリクエストのクエリ数の記録。
- 依存: なし。lc_messages の件は v12-defects に書く。

**M11 サインインと 2FA**（S〜M）
- id: signin-failures-totp-window、webauthn-attestation-formats、rate-limit-semantics
- 目的: speakeasy の置き換え（GHSA-2m5x の修正）、ratelimiter と ioredis の更新を守る。
- suite と観測（write matrix の account ドメイン）:
  - 存在しないユーザー、凍結ユーザー（e03a5f46 と、履歴が 0 行であることで判定の順序を固定）、型の不正
  - TOTP のパスワード誤りと token の組み合わせ、ステップ k=-3〜+3（±2 は受理、±3 は拒否）、i/2fa/done の受け入れ幅
  - WebAuthn: packed と fido-u2f の成功と各エラー。cbor が Buffer を返す契約を dependency-contracts に足す。
  - レート制限:
    - request-reset-password で 204 が 3 回、その後 429
    - IPv6 の /64 によるまとめ
    - notes/reactions/delete のスライディングログ（約 7 秒）
    - 任意で signin の 10 回 / 時
- 依存: なし。保存済みの資格情報は M13。

**M12 メールと signup**（S）
- id: signup-email-pending、active-email-validation-default、smtp-auth
- 目的: bcryptjs、nodemailer、deep-email-validator の更新で、メール必須のインスタンスの登録や、認証付き SMTP が黙って壊れるのを防ぐ。
- suite と観測:
  - write matrix:
    - emailRequiredForSignup=true での signup から signup-pending までの全経路（8 ケース）
    - enableActiveEmailValidation=true での available と理由（format / disposable / mx）。read matrix に置く。update-email と signup が拒否されない経路も。
    - SMTP シンクに transcript（STARTTLS、AUTH の方式と資格情報）を持たせ、無認証、AUTH PLAIN、LOGIN のみ、STARTTLS+AUTH の場合を admin/send-email で確かめる。
  - dependency-contracts に deep-email-validator を足す。
- 依存: オーナー判断 2（nodemailer の遡及確認）

**M13 旧ビルドが書いた状態との継続性（DB・Redis・時刻）**（M。入力の effort は L だが、提案は S/M に分けられる）
- id: v12-written-persisted-state、upgrade-redis-state-continuity、tz-variant-same-zone-relative-times
- 目的: すべてのスイートが空の DB と Redis から始まるので、「旧ビルドが書いたデータを新ビルドが読めるか」を誰も見ていない。
- suite と観測:
  - write matrix に「既存の資格情報」を足す。`$2a$08$` 形式のハッシュと固定の base32 の TOTP 秘密鍵を SQL で入れる。TOTP のコードは node:crypto の独立実装で作る。
  - read matrix に旧来のリアクションキー（like、pudding など）のノートを足す。
  - write matrix に、固定の user_keypair で送った署名の検証を足す。
  - schema-guard に、新しい移行の revert と再実行を足す。
  - write matrix の終わりに Redis のキー配置の一覧と、system の repeat zset を記録する。
  - bull 4.16.5 が書いた凍結状態（遅延した pollEnded、再試行中の deliver と webhook、repeat）を起動前に復元し、それぞれ発火することを確かめる。
  - prefix を省略した fixture の変種を足す。
  - timezone 変種で、アプリと DB のゾーンを別々にする（例: DB は Pacific/Kiritimati、アプリは America/St_Johns）。
- 依存: P0（prefix）。本番 dump の復元は、本番前のリハーサルで一度だけ行う。

**M14 キューの登録内容（オプション・cron・遅延）とプロセス構成**（S〜M）
- id: app-job-options-unobserved、repeatable-cron-registration、delayed-job-time-promotion、expired-muting-unmute-event、daemons-and-cluster-boot
- 目的: Bull から BullMQ に移ると、timeout と backoffStrategies が消え、cron が重複し、遅延ジョブが発火しなくなるおそれがある。
- suite と観測:
  - write matrix:
    - getRepeatableJobs の {name, cron, tz, every} を 5 件記録する。
    - アプリが積んだジョブの、正規化した opts をキューごとに 1 件記録する。queue-tools の queueJobOptions と一致することも assert する。
    - 投票の pollEnded は inject を使わず、遅延ジョブが自然に発火するのを待つ。
    - 連合試験の 503 では target.delay が [60000, 72000] であることを確かめる。
    - ミュート期限切れの unmute イベントがストリームに出ること。
  - 別の CI ジョブで、クラスタリングとデーモンを有効にしたスモークを回す。
    - 'All workers started'
    - Janitor が 10 分前と 1 分前の行のどちらを消すか
    - queueStats の activeSincePrevTick の合計が K になること
    - serverStats の形
    - SIGTERM で終了コード 0
    - 任意で、worker をまたいだキャッシュの整合
- 依存: なし

**M15 チャートの値**（M）
- id: chart-values、chart-flush-and-chart-cron-processors、chart-values-shape-only
- 目的: federation の tickMinor のサブクエリ最適化、TypeORM の `.set()`、pg の bigint の扱い、shutdown での保存を守る。
- 決定: 停止後に dump する方式（shutdown hook の順序と DROP DATABASE との競合がある）は採らない。probe-hooks.mjs で 1,200,000 ms の setInterval を横取りし、IPC の `regression:charts-save` で任意のときに保存する方式にする。
- suite と観測（write matrix の last フェーズ）:
  - 保存したあと、API と day テーブルを記録する。普通の列は合計、累積列は最新の行、unique 列は temp の和集合の件数にする。
  - federation のホスト構成（凍結、blockedHosts、30 日より古い、片方向と相互）を作り、tick と resync を inject して、絶対値を独立した SQL の期待値と比べる。
  - clean は 2 日前と 4 日前の行で窓を固定する。
  - stop() で終了コードと保存エラーのログを確認する。
  - 再試行のタイミングに依存する列（deliverFailed など）は除く。
- 依存: なし。write-matrix.md:27 の cron 競合の除外を削除する。カバレッジ報告が、実行されていない tick を covered としている誤りも調べる。

**M16a media proxy、形式の一覧、バッジ**（M）
- id: media-proxy-unexecuted、drive-format-corpus
- 目的: sharp、file-type、@koa/router（`/:url*`）の更新から、リモートの絵文字、URL プレビューの画像、切り抜きの経路が黙って 404 や 403 になるのを防ぐ。
- suite と観測:
  - write matrix に `media` ドメインを新設する。CustomEmojiService.ts:115 と getStaticImageUrl が実際に作る URL の形で /proxy を叩く。
    - static、preview、badge（平坦な画像では 404）、SVG、html では 403、上流 404、ブロックされたリダイレクトでは 500、url の重複では 400、ローカルの切り抜き
    - 記録するもの: ヘッダー、sharp のメタデータ、バッジのアルファ被覆率の段階（画素ダイジェストは取らない）、loopback の UA
  - read matrix: リモート絵文字の packed url を記録する。
  - social ドメインに形式の一覧を足す: webp、アニメーション webp、bmp、tiff、ico、avif、mp4、webm、音声、pdf、zip、SVG でない XML、壊れた IHDR。maintenance-env では ffmpeg を必須にする。
  - /twemoji-badge は C3 にまとめる。
- 依存: I1。GHSA-gq5q の修正はこの基準を取ってから行う。

**M16b 取り込みの上限と外部取得**（S〜M）
- id: multipart-upload-envelope、download-size-limit、drive-quota、url-preview-charset
- 目的: multer、busboy、got の更新でファイル名の文字化け、上限の判定、プレビューの文字コードが変わるのを防ぐ。
- suite と観測:
  - write matrix:
    - 生の multipart で送る: UTF-8 のファイル名、filename*、パス付きの名前、blob、name の trim、FILE_REQUIRED、LIMIT_UNEXPECTED_FILE、2 ファイル、途中で切れた本文。multer の一時ファイルの数も記録する。
    - maxFileSize の境界（ちょうどと +1、Content-Length ありとチャンク転送）を /proxy、uploadFromUrl、リモートの添付で確かめる。
    - 容量の上書き 1 MB での境界（ファイル 0 件のときの NaN 素通りを含む）。
  - 単体テスト url-preview.ts: Shift_JIS、EUC-JP、og と twitter の優先順位、汚い HTML、失敗時の '{}' と max-age=86400 をゴールデンで固定する。
- 依存: オーナー判断 5（maxFileSize）と判断 2（multer）

**M17 書き込みの強制と設定に依存する分岐**（S〜M）
- id: blocking-enforcement-writes、meta-driven-behavior、update-endpoint-positive-branches、reset-db-production-guard、note-visibility-coercion、webhook-event-triggers
- 目的: SQL 最適化でブロックの確認や meta によるガードが落ちるのを防ぐ（プライバシーに関わる）。reset-db の本番ガードも守る。
- suite と観測:
  - 回帰ハーネスの scenarios.mjs:88-89: ブロック中のリアクション、Renote、引用、投票、メッセージ、リスト追加が、どれも YOU_HAVE_BEEN_BLOCKED になること。通知が増えないこと。
  - 見えないノートへのリアクションが 500 になる現状の固定。
  - write matrix:
    - ブロックの副作用（申請の取り消し、Reject、Undo の配送）
    - disableLocal / GlobalTimeline でのロール別の拒否と、ストリームの変種
    - hiddenTags によるトレンドの除外
    - ID を参照する更新の正常分岐（フォルダーの移動、アンテナの src、チャンネルのバナー、ページのアイキャッチ）。stream に fileUpdated を足す。
    - サイレンスや Renote による公開範囲の強制
    - note / follow 系の Webhook の発火
  - 回帰ハーネスの終盤: 匿名の reset-db が 500 になることを固定する。
- 依存: M5（ブロック時の配送）

**M18 bull-board の認可**（S）
- id: bull-dashboard-auth
- 目的: @bull-board の更新や koa-mount の変更で、キューのデータやジョブ操作が匿名に開放されるのを防ぐ。セキュリティの回帰にあたる。
- suite と観測: write matrix の admin ドメイン。advisory-tests.json に紐付ける。
  - 6 種類の身元で、/queue、/queue/api/queues、静的ファイル、大小文字や符号化や二重スラッシュの変種を redirect manual で叩く。
  - 拒否される身元で PUT の retry / clean を送り、ジョブが残ることを確かめる。
  - スタッフではキュー名の一覧を記録する。
- 依存: I1

**M19 SQL 最適化とインデックス追加の前提**（S〜L）
- id: query-plan-index-usage-unobserved、service-version-matrix、same-ms-ties-unseeded、query-count-blind-spots、collation-dependent-order、processor-batch-boundaries、cache-cold-paths
- 目的: 小さなシードでは、インデックスが使われなくなっても結果は同じになる。そのため本番で 10 秒の statement_timeout を超えて 500 になる変化を、ゲートは捕まえられない。
- suite と観測:
  - (1) S〜M: probe-hooks で、タグ付けした主要な読み取りの SQL 文字列を正規化して固定する（read-matrix-baseline）。基準を更新するときは EXPLAIN の添付を必須にし、read-matrix.md に書く。
  - (2) L、別の CI ジョブ: generate_series で 100〜200 万件の note を作り、EXPLAIN で buffers の予算と Index Cond の有無を確かめる。このジョブの時間が許容できなければ、手作業の EXPLAIN チェックリストで代える。
  - PG のバージョン: P0 で本番が 18 以外と分かった場合だけ、そのメジャーで regression、read normal、write、schema-guard のジョブを 1 本足す。docker-compose.yml の Redis のメジャーを固定する。
  - 同時刻の行: read matrix に published が同一のリモートノートを 3 件入れ、日時カーソルの境界での集合を固定する。published が 2000 年より前の行で、id 範囲化の検出も。
  - 任意: クエリ数の死角、照合順序の記録、バッチ境界（100 / 10 / 8 件を超える fixture）、未登録の絵文字のショートコード（prefetchEmojis のクエリ）。
- 依存: P0

**M20 RE2 と非 ASCII のテキスト処理**（S〜M）
- id: re2-and-non-ascii-text-processing
- 目的: Node を更新したときに re2 のビルドに失敗して JS の RegExp に落ちると、先読みを受け入れて ReDoS の防御が消える。mfm-js のハッシュタグ規則や、正規化の SQL 化にも備える。
- suite と観測:
  - write matrix: i/update の mutedWords に、先読み、後方参照、`/ミス+キー/i`、各フラグ、不正な形式を渡す。
  - dependency-contracts（S）: re2 のパターンとフラグの表、mfm-js のハッシュタグ・メンション抽出、normalizeForSearch の出力。
  - read matrix: 日本語、全角、İ、ß のタグとユーザーでの検索、トレンド。
  - stream: 日本語の正規表現ミュート。
- 依存: なし。re2 の契約は Node 更新の前提。

### Medium（クライアント）

**C1 MFM の描画**（M）
- id: mfm-rendering-unseeded
- 目的: mfm-js がフォークの git 依存であること、katex、prismjs、Vue の h() の変更から守る。
- suite と観測（screen matrix）:
  - animatedMfm=false の view で /mfm-cheat-sheet を開き、追加の入力の Mfm の部分木を記録する（fg / bg、position、scale の上限、未知の fn、コード言語、search、plain、ZWJ の絵文字、dlsite）。
  - inline の animation-* と transform-origin だけを記録する。
  - stranger の home ノートで実際のノートの文脈を確認する。既存の基準が変わらないことも確かめる。
  - 任意: katex と Prism の出力のダイジェストの契約。
- 依存: なし

**C2 リアルタイムの反映**（S と M）
- id: client-realtime-application
- 目的: Vue の反応性、misskey-js の Stream、ioredis の変更でライブ挿入やリアクションの更新が止まるのを防ぐ。
- suite と観測:
  - (A) S: 全画面で WebSocket の送信フレーム（connect、s / sr / un、readNotification）を集合として記録する。
  - (B)(C) M: 静的画面の後にライブ段階を足す。投稿、リアクションとその取り消し、投票、削除、メンションを起こし、DOM の条件で待ってから記録する: 要素数、id の順、件数、トースト、スクロール時の「新しいノート」。
  - ライブで作ったものは o.alias に登録する。
- 依存: なし

**C3 絵文字の資産とリアクションの表示**（S〜M）
- id: emoji-assets-and-reactions
- 目的: バックエンドの @discordapp/twemoji 14 とクライアントの emojilist.json の食い違い、twemoji の更新から守る。
- suite と観測:
  - 回帰ハーネス: /twemoji と /twemoji-badge の status、ヘッダー、IHDR、緩い画素署名。不正な名前で 404。emojilist.json の全文字を char2fileName に通し、ファイルがないものの一覧を記録する。
  - dependency-contracts: twemoji の版と dist/svg の集約ハッシュ。
  - screen matrix: followee/public に各種のリアクションを付けた状態を記録する。
  - リアクションの正規化の表は M10 にまとめる。
- 依存: なし

**C4 オーバーレイ以外の未訪問の画面（ルート一巡、Pages と AiScript、メディア操作）**（S と M）
- id: unvisited-routes-sweep、aiscript-pages-plugins、media-crop-upload-viewer
- 目的: Vite の chunk や CJS の相互運用（vuedraggable、cropperjs、photoswipe）、AiScript の更新、MiAuth の同意画面を守る。
- suite と観測:
  - Tier 1（S）: router.ts を解析し、全ルートを viewer と admin で開く。ルートのクラス、page errors、chunk の status を記録する。スキップするものは理由つきのリストにする。
  - Tier 2（M）: 決定的な主要画面（設定、管理、user のタブ、MiAuth、legacy auth）の要素ダイジェスト。
  - Pages: 決定的な HPML と AiScript のページを入力つきで記録する。
  - プラグイン: 凍結した AST の fixture を localStorage に入れて確認する。
  - scratchpad: Mk:api を固定する（GHSA-gmq6 の修正前に）。
  - browser.mjs: クライアント側のアップロード（2048 px への縮小、WebP から JPEG）、アバターとバナーの切り抜き、PhotoSwipe、センシティブ画像の表示と非表示。
- 依存: H4 の操作の枠組み

**C5 端末の種類、別 UI、時刻とウィジェット**（M）
- id: device-class-and-alt-uis、time-masking-and-hidden-widgets、builtin-theme-compile
- 目的: スマートフォンのドロワー、デッキのカラム、中間の幅、classic / zen、ウィジェット、アプリ内チャートを守る。
- suite と観測（screen matrix）:
  - デッキのプロファイルを registry に入れ、全種類のカラムとフォルダーを 1920 幅で記録する。
  - 1024 幅、classic、?zen、Pixel 5 のデスクトップ版ドロワーの操作。
  - test-ui に MkTime の契約（固定時計、オフセット、モード、ゾーン）を足す。
  - 時計を固定した view で、決定的なウィジェットとチャート（同じマシンでの A/B）を記録する。
  - 組み込みテーマを一巡する。
- 依存: H4

### 低優先（余力で、または Phase 2 の該当作業の直前に）

- **build-output-contracts（C6）**: ビルド出力の CSS のベンダープレフィックスの数と集合、JS の構文機能の集合、全 26 ロケールのハッシュ、boot.js の言語検出。S。Vite 8 の遡及確認はオーナー判断 2。
- **service-worker-behavior**: SW の登録と cache keys の明示的な記録（screen matrix）。バッジの経路は C3 と M16a で扱う。Web Push の配送は 3 章のとおり対象外。
- **integration-oauth-local-half**: /api/connect、/api/signin/*、/api/disconnect のうち、ローカル側（redirect、Cookie、Redis の state、integrations の削除）。
- **openapi-spec-output**: /api.json の変換結果をダイジェストで固定する。
- **server-info-shape**: server-info と admin/server-info のキーと型だけを固定する。
- **captcha-fail-closed**: captcha を有効にした状態で外部に到達できないと、拒否されることを固定する。

---

## 3. 意図的に対象外とするもの（既知の死角として docs/maintenance に記載する）

| 対象 | 理由 |
|---|---|
| dead-or-legacy-ap-paths（icon.ts / identifier.ts の型だけのコード、getHistory、`acct:` の keyId、旧来の連携 PropertyValue） | 型だけのコード、ログ用のコード、現行の相手が送らない入力 |
| external-service-only-paths（DeepL での翻訳成功、hCaptcha / reCAPTCHA の成功、OAuth のトークン交換、Twitter 連携） | 宛先がハードコードされた外部サービス。Twitter の API は提供終了。翻訳の 204 だけは観測できる。 |
| web-push-delivery | HTTPS のプッシュサービスの代役と RFC 8291 の復号が要り、文書で対象外と決め済み。将来の選択肢として、probe-hooks で sendNotification を差し替えて記録する方法（service-worker-behavior の提案 A）を残す。購読先の SSRF の判断と一緒に再検討する。 |
| processor-concurrency-limiter-done-style、キューの limiter と concurrency | スループットの性質。機能的な結果はジョブの結果の記録で捕まる。stall のタイミングは決定的にできない。 |
| log-only-and-type-only-code（renderError、queue/types.ts、test チャート、起動失敗での fatal exit） | ログ、型、fixture。起動の失敗はすぐ目に見える。 |
| dev-only-and-listen-errors | NODE_ENV=production では到達しない。listen の失敗は全スイートの失敗になる。 |
| video-thumbnail-remote | ffmpeg の出力がホストに依存する。 |
| api-doc-openapi（/api-doc） | 外部 CDN に依存し、ネットワークガードで遮断される。/api.json は低優先の項目で扱う。 |
| external-embeds-and-tools（実在の summaly / oEmbed / RSS、/bios、/cli、/flush） | 外部サービスや他のブラウザーエンジンが要る。セキュリティ上の部分は test-security.mjs で固定済み。 |
| dead-client-dependencies（three、vanilla-tilt、クライアント側の twemoji-parser） | 実行時に使う箇所がない。 |
| undefined-order-single-row-lookups（hashtags/search の順序、md5 での重複判定） | v12 自体で順序が未定義。固定すると偶然を凍結することになる。レビューのチェックリストで扱う。 |
| dead-or-race-only-db-paths（calcDriveUsageOf*、NoteCreate の Duplicated note、ApPerson の同時解決、DriveService のリンクの重複） | 死にコード、または真の並行性でしか再現できない。共通の判定は M10 の単体テストで守る。drive_file.uri に一意インデックスを足す場合は再検討する。 |
| 凍結したホストへの配送 skip（DeliverProcessorService.ts:63-74） | 1 時間のプロセス内キャッシュのせいで結果が実行順に依存する。必要なら、連合試験の新しいインスタンスで別途扱う。 |
| ActivityPubServerService の isSelfHost の 500、ApInboxService.ts:282-283、WebFinger の Invalid uri の分岐 | 不正な行や悪意のある相手が要る。署名者ホストの確認の後ろにあって到達しない。 |
| 期限切れの投票への vote（ApNoteService.ts:257-258）、Move、Note の Update、actor の不一致、Undo Accept、Collection の展開 | ログにしか影響しない、守るべき挙動がない、送る相手がいない。Collection の検証は type-boundaries.ts で固定済み。 |
| android-safetynet、tpm のアテステーション | 期限切れのルートや廃止された API に依存する。tpm は 'unsupported fmt' を固定すれば十分。 |
| メールの実在 MX と smtp の理由、PG のロケールと ctype のホスト差、lc_messages | ホストやネットワークに依存する。lc_messages は v12-defects に記載する。 |
| S3 の virtual-host 形式、GCS の part-size の分岐、250 MB の実寸の上限、/app-default.jpg | DNS や外部ホストが要る、または参照されていない。 |
| useStarForReactionFallback の三項演算子だけを確かめるケース | 価値が低い（M10 の表の 1 行で足りる）。 |
| 音、SW の notificationclick とオフライン時のフォールバック文言、:hover / :focus、未検証の @media の幅、admin/queue と database のダイジェスト | ホストやタイミングへの依存。Phase 2 の変更が触らない静的コード。C4 の Tier 1 で読み込みだけは確認する。 |
| ストリームの keepalive の長時間 idle 試験、users/reactions の id と createdAt の 1 ms のずれ | 30 秒以上の待ちやタイマーへの依存。制御できない。サーバーライブラリを差し替える場合の手作業のチェック項目にする。 |
| SVG やバッジの画素単位の一致 | libvips と zlib の版で正当に変わる。同じマシンでの A/B で確認する。 |

---

## 4. Phase 2 の作業ごとの注意

**全般**
- 観測は**変更前のビルドで先に記録**し、Phase 2 の変更はその後に入れる。観測の追加と挙動の変更を同じ PR に混ぜない。
- 基準の差分は必ずレビューする。挙動の変化を受け入れる場合は v12-defects.md か、変更の記録に理由を書く。
- 並行作業で基準ファイル（baseline.json、各 matrix の baseline）がぶつかる。作業項目ごとに担当するドメインやファイルを分け、再記録は直列にする。

**パッケージの更新**
- dependency-contracts の固定ベクターがあるものは、それが最初の防御線になる。ないものは、該当する作業項目のアプリ側の観測が頼りになる。
- 2 つのビルドでの A/B（screen-ab.yml）はクライアントの更新に限って使う。
- jsdom と parse5 は M4 と M9 が済むまで更新しない。

**sharp / libvips**
- H2 と M16a の観測は、形式、寸法、メタデータの有無、許容差つきの色に限っている。バイト列の差分では失敗しないので、画質の差は同じマシンでの A/B で見る。

**Node**
- re2 がビルドに失敗したら**失敗させる**。JS の RegExp に黙って落とさない。
- punycode を外す場合は、blockedHosts の照合（M6）の差分を確認する。
- クラスタリングの起動は M14 のスモークで確認する。

**Bull / BullMQ / ioredis**
- キューのライブラリを変える場合は、デプロイ手順に drain か移行の手順を必須にする。ゲートでは「Redis に残ったジョブが生き残るか」を証明できない（M13 の凍結状態は旧形式の読み込みを確かめるだけ）。

**Koa から Fastify への移行**
- Phase 2 の最後に回す。I1、M1、M2、M3、H2、M16a、M18 が揃ってから着手する。
- 想定される差分は、ヘッダーの許可リスト、ヘッダー名の一覧、リダイレクトのコード、404 と 413 の本文に出る。

**インデックスの追加**
- 非一意インデックスは、'database schema indexes' の差分と planner 変種による結果の同一性で守られる。性能面の後退は M19 が済むまで捕まえられないので、本番規模での EXPLAIN（COSTS OFF の計画と buffers）を PR に添付する。
- 一意インデックスの追加・削除・部分化・NULLS NOT DISTINCT は、M10 の uniques ガードと重複キーのシナリオができるまで行わない。drive_file.uri に一意インデックスを足すと DriveService.ts:567 の分岐が生き返るので、同時にその経路のテストも足す。
- 本番の PG メジャーが 18 でなければ、PG18 の機能（skip scan、OR から ANY への変換、新しい構文）に頼らない（M19）。

**SQL の積極的な最適化**
- read matrix が固定している読み取り API は着手してよい。SQL 文字列の固定（M19 (1)）ができた後は、差分に EXPLAIN を添付する。
- 次の箇所は、それぞれの作業項目が済むまで触らない: チャートの tick と resync（M15）、配送先と共有 inbox（M5）、ブロックと meta のガード（M17）、ドライブ使用量（M16b）、featured（H1）、sinceDate / untilDate の id 範囲化（M19 の同時刻）。

**承認済みのセキュリティ修正**（オーナーが承認したものに限る。承認は [decisions.md](decisions.md) に記録する）
- 修正前の挙動を固定してから修正し、基準の変化を意図したものとして記録する。対応する作業項目は次のとおり。
  - GHSA-2m5x（TOTP の再利用）: M11 と M13
  - GHSA-38w6（bull-board の Cookie と CSRF）: M18。GHSA-9fj2 は影響確認で非該当だが、認可の回帰は M18 で防ぐ。
  - GHSA-gq5q（media proxy の UA）: M16a
  - GHSA-gmq6（AiScript の Mk:api）: C4
- advisory-tests.json に紐付けを足す。

**本番構成に依存する部分**
- P0 の結果を [status.md](status.md) の「本番構成」に書く。オブジェクトストレージ、proxyRemoteFiles と mediaProxy、PG と Redis のメジャー、Redis の prefix が対象。未確認のまま該当箇所を変更しない。
