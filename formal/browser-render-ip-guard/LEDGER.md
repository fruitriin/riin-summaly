# 台帳: `browser-render-fallback.ts` と `url-guard.ts` の予約 IP 判定

調べた日: 2026-12-20。対象コミット: `f0c13a8`（発見時）→ `33d083a`（phase24.4 修正基点）。
**状態: phase24.4 で修正済み**（Worker `tools/cf-browser-worker/src/url-guard.ts` を summaly 側 `ipaddr.js` 2.4.0 に統一。本番反映の Worker 再デプロイは `honban-ops` 運用者作業）。

## ファイル

| ファイル | 中身 |
| --- | --- |
| `ORACLE.md` | バグ種別 B1〜B3 とオラクルの出どころ |
| `lean/IpGuard/Spec.lean` | `ipaddr.js` 2.4.0 実測 `SpecialRanges` と Worker 15 CIDR のモデル |
| `lean/IpGuard/Code.lean` | 現行 `summalyIsPublic` / 修正前 `legacyWorkerIsPublic` / 修正後 `workerIsPublic` |
| `lean/IpGuard/Bugs.lean` | 修正前 Worker が許可・修正後 Worker が拒否する反例定理（RFC 6145 全 $2^{32}$、`3fff::1`、`192.175.48.1`） |
| `lean/IpGuard/Proof.lean` | `summaly_ipv4_mapped_equiv`・`worker_ipv4_mapped_equiv`（全 $2^{32}$）と `worker_agrees_with_summaly`（全 IPv4 + 全 IPv6） |
| `sensitivity.json` | B1〜B3 の感度分析 |
| `../../test/formal-browser-render-ip-guard.test.ts` | 旧 12 予約域回帰テスト + IPv4 全 18 予約域（生・mapped）と IPv6 全 15 予約域の境界内側・外側突き合わせテスト |

---

## IPGUARD-WORKER-001: Worker `url-guard.ts` が summaly 拒否の予約 IP 域を許可する

- **主張（ドメインの言葉）**: `tools/cf-browser-worker/src/url-guard.ts` は、`src/utils/browser-render-fallback.ts`（`ipaddr.js` 2.4.0）が拒否する予約 IP 域を同じく拒否する。
- **バグの種類**: B1（`ORACLE.md`）
- **オラクルの出どころ**: 文書（`src/utils/browser-render-fallback.ts`、`tools/cf-browser-worker/src/url-guard.ts`）
- **修正内容（phase24.4）**:
  - `tools/cf-browser-worker/src/url-guard.ts` に不足予約域を追加（summaly 側 `isPublicIpAddress` は未変更）:
    - IPv4: `192.31.196.0/24`（AS112）、`192.52.193.0/24`（AMT）、`192.175.48.0/24`（Direct Delegation AS112）
    - IPv6: `::ffff:0:0:0/96`（RFC 6145）、`2001::/23`、`2620:4f:8000::/48`（AS112-v6）、`3fff::/20`（RFC 9637）、`5f00::/16`（SRv6）
  - Worker テスト（`tools/cf-browser-worker/test/worker.test.ts`）に予約域内側拒否と境界外側許可を追加
  - summaly 側テスト（`test/formal-browser-render-ip-guard.test.ts`）で全予約域の境界内側・外側（IPv4 は生・IPv4-mapped 両方）の両系一致を固定
- **モデル**: `lean/IpGuard/Bugs.lean`（`bug_legacy_worker_allows_rfc6145_witness`, `bug_legacy_worker_allows_rfc6145_all`, `bug_legacy_worker_allows_doc_3fff_witness`, `bug_legacy_worker_allows_as112_v4_witness`）、`lean/IpGuard/Proof.lean`（`worker_agrees_with_summaly`, `worker_ipv4_mapped_equiv`）
- **環境の仮定**: `ipaddr.js` 2.4.0 の `IPv4/IPv6.prototype.SpecialRanges` を `node` で実測してモデル化
- **機械の結果**:
  - `lake build`: 成功（13 jobs）
  - `fm-lean-axioms . IpGuard`: 13 個の定理すべてが標準の 3 公理（`propext`, `Classical.choice`, `Quot.sound`）のみに依存
  - `fm-escapes .`: 抜け道 0 件（5 ファイル）
- **範囲**: 上限なし（全 IPv4 $2^{32}$ + 全 IPv6 $2^{128}$）
- **方法**: Lean 4 機械検証 + `fm-lean-axioms` + `fm-escapes` + `fm-sensitivity` + Vitest 境界突き合わせテスト
- **感度**:
  - B1: 検知できる（`lean/drop_extra_blocked_v6`）
  - B2: 検知できる（`lean/skip_mapped_extract`）
  - B3: 検知できる（`lean/sorry`, `lean/axiom`）
- **反例（修正前 witness）**:
  - `https://[::ffff:0:127.0.0.1]/`（RFC 6145 IPv4-translated loopback）: summaly 拒否 / 修正前 Worker 許可 / 修正後 Worker 拒否（`bug_legacy_worker_allows_rfc6145_all` で全 $2^{32}$ 個の `::ffff:0:<v4>` について証明）
  - `https://[3fff::1]/`（RFC 9637）: summaly 拒否 / 修正前 Worker 許可 / 修正後 Worker 拒否
  - `https://192.175.48.1/`（AS112）: summaly 拒否 / 修正前 Worker 許可 / 修正後 Worker 拒否
- **判断**: phase24.4 で修正済み（Worker 再デプロイは `honban-ops` セッションの運用作業）
- **固定（lock）**: `pnpm exec vitest run tools/cf-browser-worker/test/worker.test.ts test/formal-browser-render-ip-guard.test.ts`、`cd formal/browser-render-ip-guard/lean && lake build && fm-lean-axioms . IpGuard`

---

## IPGUARD-MAPPED-001: 初期仮説の反証（`::ffff:192.88.99.1` は現行実装で拒否される）とデッドコード観察

- **主張（ドメインの言葉）**: 初期仮説「`isPublicIpAddress` の `else` 分岐を IPv4-mapped IPv6 が素通りするため、`::ffff:192.88.99.1` が許可される」は、**現行 `ipaddr.js` 2.4.0 下では成り立たない（反証）**。
- **バグの種類**: B2（`ORACLE.md`）
- **オラクルの出どころ**: 文書（`src/utils/browser-render-fallback.ts` の JSDoc）
- **残るコード上の観察（実害なし・潜在的欠陥）**:
  - `src/utils/browser-render-fallback.ts` の `if (o[0] === 192 && o[1] === 88 && o[2] === 99) return false;` は `else` 側にあるため構造上は IPv4-mapped 分岐で実行されない。現在は `ipaddr.js` 2.4.0 側で防がれている。phase24.4 では summaly 側を変更しない方針のためそのまま維持している。
- **範囲**: 上限なし（全 IPv4 $2^{32}$）
- **方法**: Lean 4 機械検証（`summaly_ipv4_mapped_equiv`, `worker_ipv4_mapped_equiv`）+ Vitest 実装確認
- **判断**: 契約として固定（`test/formal-browser-render-ip-guard.test.ts`）

## 付帯観察（モデル外）

- `tools/cf-browser-worker/src/url-guard.ts` の `ipv4ToUint32` / `expandIpv6` の文字列パースやゾーン ID（`%`）処理、および `DNS` 解決（Worker 側では不可）は本モデルに含めていないため **未検証**。
- 将来の `ipaddr.js` バージョンアップで `SpecialRanges` が変わった場合は、`test/formal-browser-render-ip-guard.test.ts` の境界テストと `Spec.lean` を更新する必要がある。
