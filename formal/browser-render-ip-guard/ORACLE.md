# オラクル: `browser-render-fallback.ts` と `url-guard.ts` の予約 IP 判定一致

## 対象

- 対象: `src/utils/browser-render-fallback.ts`（`isPublicIpAddress`、`validateBrowserRenderTargetUrl`）および `tools/cf-browser-worker/src/url-guard.ts`（`validateTargetUrl`）
- 真実の源: 文書（`src/utils/browser-render-fallback.ts` の JSDoc「IPv4-mapped IPv6 展開・NAT64 / 6to4 / 予約域拒否を含む」、および `tools/cf-browser-worker/src/url-guard.ts` の「非公開 IP / 内部ホスト拒否」）
- 決めた人・日付: Antigravity（2026-12-20）。phase24.4 で Worker 側を summaly 側に統一

## バグの種類

| ID | バグの種類（ドメインの言葉で） | 安全性 / 活性 | 品質目標 | 出どころ |
| --- | --- | --- | --- | --- |
| B1 | `tools/cf-browser-worker/src/url-guard.ts` が、`src/utils/browser-render-fallback.ts`（`ipaddr.js` 2.4.0）が拒否する予約 IP 域（RFC 6145 `::ffff:0:0:0/96`、`3fff::/20`、`2001::/23`、`2620:4f:8000::/48`、`5f00::/16`、`192.31.196.0/24`、`192.52.193.0/24`、`192.175.48.0/24` 等）を許可し、2 システム間で判定が食い違う | 安全性 | 必須 | 文書 |
| B2 | `summaly` 側・Worker 側の IPv4 と IPv4-mapped IPv6（`::ffff:v4`）の判定が食い違う | 安全性 | 必須 | 文書 |
| B3 | 証明の抜け道（`sorry` や独自 `axiom` による空虚な緑） | 安全性 | 必須 | 文書 |

## 環境の仮定

- `ipaddr.js` 2.4.0 の `IPv4.prototype.SpecialRanges` は `192.88.99.0/24`、`192.175.48.0/24`、`192.31.196.0/24`、`192.52.193.0/24` を含む（`node` 実測で確認済み）
- `ipaddr.js` 2.4.0 の `IPv6.prototype.SpecialRanges` は `::ffff:0:0:0/96`、`2001::/23`、`3fff::/20`、`5f00::/16`、`2620:4f:8000::/48` 等を含む（`node` 実測で確認済み）
- `Lean` モデルは `UInt8` / `UInt16` で IPv4 / IPv6 ビット表現をそのまま扱う

## オラクルの確かめ方

- B1 旧反例（修正前）: `::ffff:0:127.0.0.1`（RFC 6145）、`3fff::1`（RFC 9637）、`192.175.48.1`（AS112）は `summaly` が `false`（拒否）、`legacyWorkerIsPublic` が `true`（許可）、修正後 `workerIsPublic` が `false`（拒否）を返す
- B2 契約（正常）: 手書きの `ipaddr.js` 2.4.0 モデル上で、すべての `ip : IPv4`（$2^{32}$ 通り）に対して `summaly_ipv4_mapped_equiv` および `worker_ipv4_mapped_equiv` が成り立つ
- B1 修正後（正常）: `worker_agrees_with_summaly` が示すのは Worker モデルと（手書きの）ipaddr モデルの一致（定義上の一致を含む）。`ipaddr.js` 実装への忠実性は Lean の範囲外で、`test/formal-browser-render-ip-guard.test.ts`（`SpecialRanges` から境界を自動列挙するテスト）で確かめる
