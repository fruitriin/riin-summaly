# phase24.4 — Browser Run Worker の予約 IP 判定を summaly 側とそろえる

## 背景

2026-12-20 の形式検証（Lean 4、Antigravity 会話 84dfac2e）で見つかったバグ。成果物は `worktrees/formal-bughunt-agy/formal/browser-render-ip-guard/` と `test/formal-browser-render-ip-guard.test.ts`。

- `tools/cf-browser-worker/src/url-guard.ts` は、summaly 側の `isPublicIpAddress`（ipaddr.js 2.4.0）が拒否する予約域を許可する。例: RFC 6145 `::ffff:0:0:0/96`、`3fff::/20`、`2001:2::/48`、`2001::/23`、`5f00::/16`、`192.175.48.0/24`、`192.31.196.0/24`、`192.52.193.0/24`
- 修正案（Worker に不足分の予約域を足す）は、全 IPv4・全 IPv6 で summaly 側と一致することを Lean で上限なしに証明済み

## ゴール

- Worker の判定を summaly 側と一致させる
- 次にずれたときに気づけるよう、summaly 側と Worker 側の判定を同じ入力で突き合わせるテストを置く（phase23.2 を実装したセッションの要望）

## 実装ステップ

1. `tools/cf-browser-worker/src/url-guard.ts` に不足している IPv4・IPv6 の予約域を足す。Lean の `isIpaddrExtraBlockedV4` / `isIpaddrExtraBlockedV6` と一致させる
2. Worker のテスト（`tools/cf-browser-worker/` のテスト）に、予約域ごとの拒否のテストを足す
3. summaly 側のテストに、両方の判定を同じ入力の一覧で突き合わせるテストを置く（`test/formal-browser-render-ip-guard.test.ts` を回帰テストに書き換える）
4. 形式検証の成果物（`formal/browser-render-ip-guard/`、Lean の `.lake` は含めない）を取り込み、Lean の `Code.lean` を修正後の Worker に合わせて `lake build` と `fm-lean-axioms` が通ることを確かめる
5. CHANGELOG（unreleased）に追記する。Worker の再デプロイは honban-ops のセッションが行う（運用者の作業として計画書に書く）

## 検証

`pnpm typecheck` / `pnpm eslint` / `pnpm build` / `SKIP_NETWORK_TEST=true pnpm test`、Worker のテスト、`lake build` と `fm-lean-axioms . IpGuard`

## 運用者の作業

`tools/cf-browser-worker/` の変更を本番反映するための Worker 再デプロイ（`wrangler deploy`）は `honban-ops` のセッションが行う。
