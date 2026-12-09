# 画面の行列とスクリーンショット比較

フロントエンドの依存更新（Vue・Vite・CSS 処理など）やバックエンドの梱包の変更で、主要な画面の **構造・文言・見た目** が
変わらないことを確かめる。2 つの検査からなる。

## 画面の行列（基準との比較）

[screen-matrix.mjs](../../scripts/regression/screen-matrix.mjs) は独立した fixture で読み取り行列と同じ基本シードを作り、
Chromium で次の閲覧条件ごとに主要な画面を開く。

| 閲覧条件 | 画面 |
| --- | --- |
| `viewer` デスクトップ・英語・Asia/Tokyo | ホーム、ノート（公開・投票・CW・添付・引用）、ユーザー、フォロー一覧、エクスプローラー、通知、リスト、アンテナ、ドライブ、チャンネル、タグ、設定 |
| `viewer` デスクトップ・日本語・UTC | ホーム、投票のノート、ユーザー、通知、設定（ロケールとタイムゾーンの違い） |
| `viewer` モバイル（390×844）・英語 | ホーム、ノート、ユーザー、通知 |
| 匿名・英語 | トップ、エクスプローラー、about、ノート、ユーザー |
| 管理者・英語 | 管理トップ、ユーザー管理、設定（`admin/server-info` はマシンに依存しない固定の応答に差し替える） |
| `viewer` デスクトップ・英語・ダーク（端末の配色に従う） | ホーム、投票のノート、ユーザー、設定 |
| `viewer` デッキ UI・英語 | ホーム |

`viewer` デスクトップ・英語には、共有画面（`/share`）と存在しないページも含める。

各画面の `#misskey_app` 以下の表示されている要素ごとに、位置（子の番号の道筋）・タグ・クラス・自分のテキスト・一部の属性
（`href`・`src`・`title`・`alt` など。投稿フォームは描画ごとにランダムな placeholder を選ぶため placeholder は除く）・フォームの状態（値・チェック・選択）・画像の読み込みの成否・
`::before`/`::after` のスタイル（Font Awesome のアイコンの文字など）・計算後のスタイルを記録し、[screen-matrix-baseline.json](../../scripts/regression/screen-matrix-baseline.json) と比べる。

- スタイルはレイアウトに依存しないもの（[screen-cases.mjs](../../scripts/regression/screen-cases.mjs) の一覧）だけを比べる。
  幅・高さ・位置はマシンのフォントに、`margin` は `auto` がレイアウト後の値になり画像の読み込みでも動くため、グリッドのトラックは
  配置後の大きさになるため比べない。入力欄が前後の文字の幅を測ってインラインで設定する余白も `<measured>` にする
  （CI の Chrome と Docker の Chromium でここだけが 1px 違った）。
- ID・URL（スタイルの値の中も含む）はシードの別名に、`<time>` の中は `<time>` に、日付・時刻の文字列（各ロケールの
  `toLocaleString` の形、英語の午前・午後を含む）は `<date>` に、描画ごとに生成される UUID（スパークラインのグラデーションの参照）は
  `<uuid>` に置き換える。
  シードに無い ID を含むリンクが出たら失敗する。
- 右の列のウィジェット（今日の日付と進み具合、時間ごとのトレンド）は時刻で変わるため非表示にして比べない。
- 管理画面の概要で日単位のチャートから計算する値（連合の Sub・Pub の数と、すべての前日比）は、記録する前に `CHART` に置き換え、増減の色のクラス（`isZero`・`isPlus`・`isMinus`）も外す。
  チャートの行は毎時 55 分の `tickCharts` と定期の保存で書かれるため、実行が 55 分をまたぐかどうかで値が変わる（[screen-cases.mjs](../../scripts/regression/screen-cases.mjs) の `chartDerivedSelector`）。
- アニメーションとトランジションは止める。画面は、読み込み中のスピナーが無く要素の数が 250ms ごとに 3 回続けて変わらないまで
  待つ（15 秒で失敗）。ページのエラー・コンソールのエラー・失敗した同一オリジンのリクエストは種類だけを閲覧条件ごとに記録する
  （チャートの canvas が同じエラーを時刻次第の回数出す）。
- 読める形の要素は `elements/` に、スクリーンショットは `screenshots/` に出力する。

## スクリーンショットと要素の箱の A/B 比較

スクリーンショットはフォントの描画がマシンごとに違うため、基準画像は持たない。別のワークフロー
[screen-ab.yml](../../.github/workflows/screen-ab.yml)（後続の push で取り消されない）が、push の前のブランチの先頭
（`github.event.before`）を同じジョブの中で別のワークツリーでビルドし、**今のハーネス**と同じ固定ポート
（`REGRESSION_APP_PORT`）で両方を撮って、[screen-diff.mjs](../../scripts/regression/screen-diff.mjs) で比べる
（Chromium の canvas で PNG を読むので画像ライブラリは使わない）。

- ページ全体を撮る（`fullPage`）。画素は、チャンネルの差が 24 を超えるものを 32×32 のタイルごとに数え、8 を超えるタイルを変化とする
  （アンチエイリアスの揺れは閾値以下か薄く散る）。ページの寸法の変化、片方にしか無い画面も変化とする。
- 各要素の箱（位置と大きさ）を `elements/` に記録し、同じマシンの 2 回の間で厳密に比べる。スタイルの基準では比べない
  幅・高さ・`margin` と、画面の外のレイアウトの変化をここで捉える。
- 撮る前に、時刻（`<time>`）と文字列の日付を固定の文字列に置き換え（幅が一定になる）、identicon（実行ごとに変わる
  ユーザー ID から作られる。`/avatar/` の転送先も同じ）と活動チャートの canvas を隠す。ページヘッダーのタブの下線は、
  マウント時に一度だけ測った幅のままになり（アイコンのフォントの読み込みが間に合ったかで変わる v12 の挙動）、隠して箱も比べない。
- 同じビルドを 3 回撮った間では、タイル・箱とも差は 0 だった。
- 前のビルドが今のシードを描画できない場合（バックエンドの変更を前提にシードを変えたとき）は、警告を出して比較を飛ばす。
- A/B 比較は push ごとの前後しか比べない。赤くなった比較は、次の push で両側に同じ変化が入ると緑に戻るため、その場で対処する。
  画面の構造とスタイルの基準（上の画面の行列）は push をまたいで残る。

## 実行

```sh
node scripts/regression/build.mjs
node scripts/regression/screen-matrix.mjs
node scripts/regression/screen-matrix.mjs --record   # 候補を出力するだけで基準は上書きしない
node scripts/regression/determinism.mjs 5 screen-matrix
REGRESSION_APP_PORT=61900 node scripts/regression/screen-matrix.mjs --record   # A/B 用に固定ポートで撮る
node scripts/regression/screen-diff.mjs <before の出力> <after の出力> --report report.json   # screenshots/ と elements/ を比べる
```

CI では `screen-matrix` ジョブが基準と比べ、カバレッジを `patch-coverage` に渡す。決定性のジョブでも 5 回実行する。
