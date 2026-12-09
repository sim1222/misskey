# 依存の更新（2026-12）

ギャップ監査（[gap-audit.md](gap-audit.md)）で「今すぐ可」とした、依存契約（[dependency-contracts.mjs](../../scripts/regression/dependency-contracts.mjs)）で固定済みのパッケージの更新。
1 パッケージ 1 コミットとし、契約・回帰ハーネス・読み取り・配信・書き込みの行列の基準に差分が出ないことを条件にした。

| パッケージ | 結果 | 理由 |
| --- | --- | --- |
| date-fns（バックエンド） | 2.30.0 → 4.4.0 | バックエンドが使う `format`（ログの時刻、エクスポートのファイル名）を契約に追加し、基準のコミットの 2.29.3 で期待値を作ってから更新した。lockfile では date-fns だけが使っていた `@babel/runtime` が消えた。 |
| qrcode・rxjs・hpagent・unzipper | 変更なし | 最新版。 |
| is-svg | 見送り（4.4.0） | 6.x は文字列以外で例外を投げる。`FileInfoService` は Buffer を渡し、例外を `false` にするため、SVG を一切判定しなくなる。判定の実装も `@file-type/xml` に置き換わっており、契約の 6 例だけでは同一性を示せない。 |
| ip-cidr | 見送り（3.0.10） | 4.x で IPv4 射影 IPv6 のネットワークの範囲と包含が変わり、契約に差が出る。アプリが使う `createAddress().mask(64)` は同じだが、契約の差は挙動の変化として扱う。 |
| archiver | 後回し（5.3.2） | 8.x は ESM のクラス（`new ZipArchive()`）に作り直されており、ソースの変更が要る。ZIP のバイト列が契約と一致することを条件に、別のコミットで扱う。 |

本番依存の `yarn audit` で残る指摘は、execa 経由の cross-spawn（Windows のみ）と、ビルド用の gulp-terser 経由の terser。この範囲の外として扱っていない。
