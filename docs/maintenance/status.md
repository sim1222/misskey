# 進捗と残件（2026-12-09 時点）

現在の状態を書く唯一の文書。日付は日本時間。`v12-mod`（`bc19d4568ac1ee3a3e8d89d6e11d82449bbde444`）から何を変えたか、今どこにいるか、何が判断待ちで、何が未着手か。
作業を終えたらこの文書を更新する。ゲートの作業項目ごとの状態は [gap-audit.md](gap-audit.md) の「0. 作業項目の状態」、オーナーの判断の履歴は [decisions.md](decisions.md) にある。

## 現在地

- **Phase 0**（CI を緑かつ決定的にする）: 済み（2026-12-07、cdc5654 で CI が緑になった）。
- **Phase 1**（挙動の同一性ゲートの穴を埋める）: 途中。2026-12-08 のギャップ監査で残りを作業項目にした。P0 の一部を除き未着手。
- **Phase 2**（改善）: オーナーの判断（2026-12-08）により、ギャップ監査で「今すぐ可」「条件付きで今すぐ可」とした種類だけを Phase 1 と並行して進めている。依存契約で固定済みのパッケージの更新と、非一意インデックス・読み取りのクエリの改善。それ以外の種類は着手条件の作業項目が済むまで待つ（[gap-audit.md](gap-audit.md) の 1 章）。インデックスは本番規模の EXPLAIN が無いまま手元のベンチで進めており、本番に適用する前の確認が要る（同文書の「0. 作業項目の状態」）。

## 判断待ち

| 事項 | 選択肢 | 詳細 |
| --- | --- | --- |
| `hashtags/search` の前方一致インデックス | 入れる（API が 1〜5 ms になるが候補の並び順が変わる）／入れない（15〜17 ms のまま） | [indexes.md](indexes.md) の「ハッシュタグの前方一致検索（2026-12、判断待ち）」 |
| 本番構成（P0）の残り | 下の「本番構成」の未確認の項目を教えてもらう | H2・H3・M13・M16a・M19 の規模と、aws-sdk v3 への移行の要否が決まる（[gap-audit.md](gap-audit.md) の P0）。 |
| すでに更新後の挙動になっている依存 | nodemailer 10（更新前のビルドで SMTP の基準を取るか、10.x を基準とするか）、Vite 8（ベンダープレフィックスの欠落の確認）、multer 2.5（UTF-8 ファイル名が化けるなら不具合として記録するか `defParamCharset` で戻すか） | [gap-audit.md](gap-audit.md) の「オーナーの判断が必要な事項」2 |
| ギャップ監査のその他の判断 | 不具合として記録する候補、文書とテストの訂正（read-matrix.md の訂正は済み）、write matrix の `maxFileSize` | [gap-audit.md](gap-audit.md) の「オーナーの判断が必要な事項」3〜5 |
| 本番規模の EXPLAIN の無いままインデックスを足してよいか | ギャップ監査は本番規模の EXPLAIN を条件にしたが、これまでの 5 本は手元の合成データのベンチで入れた。このまま続けるか、本番で EXPLAIN を取ってからにするか | [gap-audit.md](gap-audit.md) の「0. 作業項目の状態」 |
| 未修正のセキュリティ問題 | どれを修正するか（修正は挙動を変える）。明示的に承認されたものはまだ無い。 | 下の「未修正のセキュリティ問題」 |
| v12 の既知の不具合（未判断 70 件） | 1 件ずつ、直すか v12 の挙動として残すか | [v12-defects.md](v12-defects.md) |
| `note.tags`・`user.tags` の使われない B-tree | 削除する（スキーマからインデックスが消える）／残す。効果と影響はまだ調べていない。 | [indexes.md](indexes.md) の「ハッシュタグの前方一致検索」に一文あるだけ |

## 本番構成（P0 の結果）

秘密値は書かない。構造と版だけを書く。

| 項目 | 状態 |
| --- | --- |
| PostgreSQL のメジャー | 18（2026-12-09 にオーナーが回答） |
| インデックスの適用方法 | 通常の `CREATE INDEX` をメンテナンス時間に適用（2026-12-09） |
| オブジェクトストレージ（`useObjectStorage`、S3 のエンドポイント形式） | 未確認 |
| `proxyRemoteFiles`・`mediaProxy`・`cacheRemoteFiles` | 未確認 |
| Redis のメジャーと `redis.prefix` の明示 | 未確認 |
| クラスタ構成と worker 数 | 未確認 |

P0 の確認項目のほかに、本番で確かめたいもの:

| 項目 | 状態 |
| --- | --- |
| OS・リバースプロキシ・libvips/libheif の版（GHSA-wwrj、GHSA-rrm8 の判定に関係） | 未確認 |
| DB の照合順序（`hashtags/search` に関係） | 未確認 |

## 済んだ作業

| 時期 | 分野 | 内容 | 主なコミット・記録 |
| --- | --- | --- | --- |
| 10/23 | 実行環境 | Node.js 24.22.1 に固定。Node 24 で動かない JSON import assertion、`re2`、Bull 4.16.5（古い msgpackr）、`@sinonjs/fake-timers` を更新。保守用の CI（`maintain.yml`）を追加。 | 7206d67、[README](README.md) の「起点の記録」 |
| 10/23〜10/26 | セキュリティ | MiAuth の XSS と公式アドバイザリー 10 件を修正。受信署名の Host・Digest・パスの必須化、JSON-LD の正規化と固定、接続前の SSRF 検査、ハッシュタグの SQL のパラメータ化、プレビュー・プレイヤーの URL。fork 独自の `LdSignatureService.normalize()` が定数を返していた欠陥も修正。summaly の修正版を同梱し、private-ip を削除、jsrsasign を Node の X509 に置き換え。 | edec480、0ce7e72〜7a23f90、4b744bb、[security-patches-2026-10-25.md](security-patches-2026-10-25.md) |
| 10/28 | セキュリティ | 公式アドバイザリー全 48 件を判定（影響あり 18、非該当 13、環境条件による 2、既対応 12、保留 3）。 | 4db0c02、[advisory-impact-2026-10-28.md](advisory-impact-2026-10-28.md) |
| 10/23〜10/24、12/09 | 依存 | バックエンド（koa、multer 2.5、nodemailer 10、sharp 0.35、pg 8.23、file-type 22、sanitize-html 2.18 など）、ルート（gulp 5、PostCSS）、フロントエンド（chart.js、sass など）を更新。監査の Critical は 0 件。12 月に date-fns 4.4.0。 | 97f7e33、9a1ec07、9a2a22a、4758f12、0fc36d7、[dependency-updates.md](dependency-updates.md)、[2026-10](dependency-updates-2026-10-24.md)、[2026-12](dependency-updates-2026-12.md) |
| 10/23〜10/24 | 型 | バックエンドの型診断を 301 件から 0 件にし、型エラーでビルドと CI を失敗させる。到達しない旧コードを削除。クライアント・テンプレート・SW を strict で検査。 | 379f594、00a6418、e033917、3c72217、[type-safety.md](type-safety.md)、[legacy-code.md](legacy-code.md)、[frontend-maintenance-2026-10-24.md](frontend-maintenance-2026-10-24.md) |
| 10/23〜12/08 | 不具合の修正 | 型で見つかった API・AP の不具合、期限なし投票の連合、`pinnedPageId: null`、クライアントの投稿フォームとダイアログ（10 月。当時の承認は各報告の記述だけが残る）、アンテナの Redis リスナー（2026-12-07 にオーナーが判断）。[v12-defects.md](v12-defects.md) は 12 月に作ったため、10 月の修正は載っていない。 | 614dc07、5b3bb76、13f64b9、ea86883、f852c6e |
| 10/23〜12/08 | 挙動の同一性ゲート | 回帰ハーネス、読み取り・配信・書き込み・画面の行列、3 インスタンスの HTTPS 連合試験、スキーマの凍結（インデックス以外）、マイグレーションのハッシュ固定、変更行のカバレッジ、5 回実行の決定性ジョブ、Docker の検証環境。 | 932b26e 以降、[regression-testing.md](regression-testing.md) と各行列の文書 |
| 12/08 | 計画 | ゲートの穴を監査し、作業項目（P0、I1、H1〜H4、M1〜M20、C1〜C5）に整理。 | f9770c3、[gap-audit.md](gap-audit.md) |
| 12/09 | 性能 | 部分インデックス 4 本と GIN 1 本、未読判定などのクエリの書き換え。アンテナを持つ利用者の `i` の API が約 110 ms → 9 ms、`hashtags/users` のクエリ単体が 13 ms → 0.3〜3 ms。 | f125a36、c6d2645、0f3234b、fa034b9、[indexes.md](indexes.md) |

## 未着手の作業

### 未修正のセキュリティ問題

修正は挙動を変えるため、1 件ずつオーナーの承認を得てから行う。推奨の順序は [advisory-impact-2026-10-28.md](advisory-impact-2026-10-28.md) の「修正する順序」。
この判定は d2ff8f6（2026-10-26 のコミット）に対して 2026-10-28 に行ったもの。その後のコードの変更で再判定はしていない。
[v12-defects.md](v12-defects.md) にもセキュリティに関わるものがある（高の `ap/get` の公開範囲、Web Push の送信先の SSRF、モデレーターによるパスワードのリセット、500 の応答のスタックトレース、削除したユーザーのトークンのキャッシュなど）。下の一覧と同じく、修正にはオーナーの判断が要る。

- 影響ありの 18 件（2026-10-28 の判定から未修正）
  - 認証: TOTP の再使用（GHSA-2m5x）、bull-board の Cookie と CSRF（GHSA-38w6）、ログアウト後も token Cookie が残る（GHSA-w98m）
  - 認可: 第三者アプリのトークンで管理設定に届く（GHSA-7pxq）、インポートで他人のファイルを読める（GHSA-g6hj）、見えないノートのリアクション（GHSA-5c3q）、認可の不足（GHSA-vwfw）
  - ActivityPub: 取得先・id・所有者・メディアタイプの検証不足（GHSA-6w2c、GHSA-675w、GHSA-m2gq、GHSA-qqrm、GHSA-5h8r）、AP の URI の XSS（GHSA-pfp5）
  - その他: RSS のレート制限（GHSA-4x7v）と RSS リンクの XSS（GHSA-p73x）、media proxy の再帰（GHSA-gq5q）、AiScript `Mk:api` のパス（GHSA-gmq6）、テーマの再帰（GHSA-wmhf）
- 環境条件による 2 件: X-Forwarded-For の偽装によるログインのレート制限の回避（GHSA-wwrj、プロキシ構成しだい）、本番 OS の libheif（GHSA-rrm8）
- 別経路で見つけた 3 件: 絵文字 ZIP の meta.json による展開先の外の参照（EMOJI-META-READ）、認証で拒否したアップロードの一時ファイル（UPLOAD-AUTH-CLEANUP）、ストリームの購読の境界（STREAM-ACCESS-BOUNDARY）
- 対応付けを保留した 3 件（CVE-2026-28431）

### v12 の既知の不具合

[v12-defects.md](v12-defects.md) の未判断 70 件（高 1、中 14、低 55）。高は `ap/get` が自ホストのノートを公開範囲を見ずに返す件。

### ゲートの穴埋め（Phase 1 の残り）

[gap-audit.md](gap-audit.md) の作業項目。項目ごとの状態は同文書の「0. 作業項目の状態」。

### Phase 2 の残り

各作業種別の着手条件は [gap-audit.md](gap-audit.md) の 1 章と 4 章。

- TypeORM・pg、Redis・Bull（BullMQ への移行）、sharp・libvips、jsdom・parse5・mfm-js、Vue・Vite の更新
- Koa から Fastify への移行（最後）、got・node-fetch から undici への移行、aws-sdk v3、NestJS のメジャー更新
- 見送り・後回しの依存: is-svg、ip-cidr、archiver 8
- 読み取り以外の SQL の最適化（チャート、配送先、ドライブ使用量など）

### インデックスの候補

[indexes.md](indexes.md) の「見送った候補」（判断待ちの `hashtags/search` を含む）。本番 DB の照合順序が C なら、`hashtags/search` は今のインデックスで足りる。

### 本番投入の前に

[README](README.md) の「本番反映前の条件」。本番規模での EXPLAIN、バックアップの復元と切り戻しの確認、上の「本番構成」の未確認の項目。
