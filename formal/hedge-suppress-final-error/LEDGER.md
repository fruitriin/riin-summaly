# 台帳: `HedgeSuppressCache` × `hedgedRace` × `isFinalError`

調べた日: 2026-12-20。対象コミット: `f0c13a8`（発見時）→ `phase24.1` で修正（ブランチ `fix/phase24.1-hedge-suppress-final-error`）
手順: `/Users/riin/workspace/formal-bughunt` のツールキット

## ファイル

| ファイル | 中身 |
| --- | --- |
| `ORACLE.md` | バグ種別 B1〜B2 とオラクルの出どころ |
| `HedgeSuppress.tla` | `FetchDeadUrl` / `FetchValidUrl` / 障害・復旧 / TTL 失効の最小モデル |
| `current.cfg` / `fixed.cfg` / `sanity-outage-suppress.cfg` / `mutant-never-suppress.cfg` | TLC 設定 |
| `traces/current-brick.json` | `current.cfg` の反例（3 状態、1 ワーカー固定） |
| `sensitivity.json` | B1〜B2 の感度分析 |
| `../../test/formal-hedge-suppress.test.ts` | TLC 反例をもとに修正後の挙動（404 / 410 / `unsupported_type` で抑制しない・全経路 429 では抑制する）を検証する回帰テスト |

---

## HEDGE-SUPPRESS-001: 単一の 404 / 非 HTML でホスト全体が 1 時間抑制される

- **主張（ドメインの言葉）**: `champion`（`default`）が 403（非 final error）で失敗した後に challenger が URL 固有の確定エラー（404 / 410 / `unsupported_type` 等）を返しても、challenger で取得可能な同ホストの別 URL までホスト抑制に巻き込まない。
- **バグの種類**: B1（`ORACLE.md`）
- **オラクルの出どころ**: 文書 + 確認済み（`docs/plans/phase20.3-hedge-negative-cache.md`、`src/utils/got.ts` L41-55 の確定エラー定義、`docs/plans/phase24.1-hedge-suppress-final-error.md` の確認）
- **実装の観察**:
  - `src/utils/hedged-fetch.ts` L299-302: `hasFinalStage1Error` を見て Stage 2 を抑止するが、`HedgedRaceAllFailedError` 自体は `hedgeFired: true` で throw する。
  - 修正前 `src/utils/got.ts` L479: `err.hedgeFired && !suppressed && !allGateFailed && suppressHost != null` だけを見て、`err.causes` に `isFinalError(c.error) === true` が含まれるかを確認せず `suppressCache.register(suppressHost, ...)` を呼んでいた（既定 TTL 1 時間）。
  - 修正後 `src/utils/got.ts` L480-481: `const hasFinalCause = err.causes.some((c) => isFinalError(c.error));` を追加し、`!hasFinalCause` のときのみホスト抑制を登録するように変更した（`fixed.cfg` の `Mode = "fixed"` に対応）。
- **モデル**: `HedgeSuppress.tla`, `NoBrickFromDeadUrl`
- **環境の仮定**: 単一ホスト、単一 challenger（`fallback_ua`）、`challenger_ok` 時は `default` が 403・challenger が正常 URL に 200 と `/dead` に 404、`all_down` 時は全経路非 final error
- **機械の結果**:
  - `current.cfg`: 違反あり（`NoBrickFromDeadUrl`、反例 3 状態）
  - `fixed.cfg`: 違反なし（27 状態を全探索）
  - `sanity-outage-suppress.cfg`: 違反あり（`NeverSuppressesOnOutage`、反例 3 状態 — 障害時抑制の到達性を確認）
- **範囲**: 有限（状態空間 27 状態、単一ホスト）
- **方法**: TLC（`fm-tlc`）+ Vitest（ローカル HTTP サーバ + 実 `scpaping()`）
- **感度**:
  - B1: 検知できる（`model/current_suppress_on_final_error`）
  - B2: 検知できる（`model/mutant_never_suppress`）
- **反例（witness）** (`traces/current-brick.json`):
  1. `Init`: `hostState = "challenger_ok"`, `suppressed = false`
  2. `FetchDeadUrl`: `/dead`（`default` 403 → challenger 404）で `suppressed = true`, `suppressSource = "dead_url"`
  3. `FetchValidUrl`: `/good` が抑制に巻き込まれ challenger が走らず失敗（`brickedByDeadUrl = true`）
- **実装での検証**: `test/formal-hedge-suppress.test.ts`（修正後の回帰テスト: `/dead` 404・`/gone` 410・`/image.png` `unsupported_type` で抑制されず直後の `/good` が取得でき、全経路 429 では抑制登録されて次リクエストが champion のみ 1 回になることを検証）
- **ドメインへの質問**:
  - 「`default` が 403 で `fallback_ua` が 404 のサイトに存在しない URL が大量に貼られる」場合、1 時間抑制より URL 単位の抑制（または抑制しない）ほうが望ましいか？（本タスクの非ゴールとして残置）
- **判断**: バグとして修正（phase24.1: `src/utils/got.ts` に `!hasFinalCause` ガードを追加）
- **固定（lock）**: `SKIP_NETWORK_TEST=true pnpm test`、`fm-tlc formal/hedge-suppress-final-error/HedgeSuppress.tla -c formal/hedge-suppress-final-error/fixed.cfg --expect ok`

## 付帯観察（モデル外）

- `src/utils/hedge-suppress.ts` は `host` のみ（port 非含）をキーにしているが、本番では通常の HTTP/HTTPS ポート運用のため本モデルでは扱っていない。**未検証**。
- `default` が 403 で `fallback_ua` が 404 を返すとき、`got.ts` L493 以降の `championCause` 優先により呼び出し元には `404` ではなく `403` が返る挙動は、仕様か未確認のため本タスクでは触れていない。

思いつかなかった種類のバグは、この検査では何にも守られていない。
