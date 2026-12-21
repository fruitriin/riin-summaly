# 台帳: Browser Run のネガティブキャッシュ（2026-12-20）

対象のコミット: 7b05757（発見時）→ f6420af（phase24.3 修正基点）。オラクルは [ORACLE.md](ORACLE.md)。
**状態: phase24.3 で修正済み**（メモリ上の `tempExpiresAt` と段階的 TTL の `expiresAt` を分離）。

## 見つかったバグ

**救えなかった事象が、Worker の一時的な失敗でついた 10 分の記録に隠されて捨てられる。**

- 修正前の `markBrowserRenderHostUnrescuable` は「strikes > 0 かつ nowMs < expiresAt なら何もしない」で二重カウントを防いでいた
- `markBrowserRenderHostNegative`（thin の Worker 5xx・通信失敗や `fetch_error` の `503 quota_unavailable`）は strikes を引き継いだまま同じ `expiresAt` を 10 分後に延ばしていた
- そのため、前回の記録が期限切れ（strikes ≥ 1）のホストで次の順になると、救えなかった事象が捨てられる
  1. URL A を描画。結果は返り、`tryBrowserRenderFallback` の `parseGeneral`（favicon の HEAD 検証）で判定待ちになる
  2. 同じホストの URL B を描画。Worker の失敗（または `503 quota_unavailable`）で終わり、10 分の記録がつく（strikes は 1 のまま）
  3. A の判定が「救えなかった」で終わる。10 分の記録を「期限内」とみなして何もしない
- 結果: 本来 4 日（strikes = 2）外すホストが 10 分で外れ、段階も進まない
- 付随して f0c13a8 以降では、`clearBrowserRenderHostStrikes` がメモリ専用の 10 分期限を SQLite に書く問題、`markBrowserRenderHostUnrescuable` の早期 return で `firstErrorAt` のリセットが飛ぶ問題、`recordBrowserRenderFetchError` が `expiresAt` を直接参照していた問題もあった

## 修正内容（phase24.3）

- メモリ上のキャッシュ型 `CachedBrowserRenderNegativeRecord` に `tempExpiresAt`（メモリ専用）を追加し、段階的 TTL `expiresAt`（SQLite 永続化）と分離した
- `markBrowserRenderHostNegative` は `tempExpiresAt` だけを延長し、`expiresAt` や SQLite は触らない
- `markBrowserRenderHostUnrescuable` の据え置き判定は段階的 TTL の `expiresAt` だけを見る。据え置きで早期 return するときも、`firstErrorAt` が残っていれば `null` にクリアして永続化する
- `isBrowserRenderHostNegative`（`canAttemptRender` 共通）と `recordBrowserRenderFetchError` は `isRecordNegative` で両方の期限を見る
- `clearBrowserRenderHostStrikes` と `recordBrowserRenderFetchError` は、SQLite には段階的 TTL の `expiresAt` だけを渡す（メモリ側では `tempExpiresAt` を引き継ぐ）
- SQLite のテーブル定義（`browser_render_negative_v2`）と `fetch_error` 起因 Worker 失敗（`503 quota_unavailable` 以外）の段階的 TTL は変更していない

## 検証結果（phase24.3 強化後モデル）

強化内容: O2 をゴースト変数 `bumpsThisLongWindow`（`Clear` / `ExpireLong` でリセット）による大域不変条件 `bumpsThisLongWindow <= 1` に強化し、発火トリガー（`thin` / `fetch_error`）と `503 quota_unavailable`・`fetch_error` の非 `quota_unavailable` 失敗をモデルに追加した。

| 確認 | 結果 | 方法 |
| --- | --- | --- |
| 修正前の実装のモデル（O1・O2） | O1 違反（反例 6 状態、`spec/traces/buggy.json`） | `fm-tlc spec/NegCache.tla -c spec/buggy.cfg --expect violation` |
| 修正後のモデル（O1・O2） | 違反なし（934 状態を全探索、ジョブ 2・MaxStrikes 4） | `fm-tlc spec/NegCache.tla -c spec/fixed.cfg --expect ok` |
| 到達性（段階 2 に届くか） | 届く（反例 3 状態、空虚でない） | `fm-tlc spec/NegCache.tla -c spec/sanity-reach.cfg --expect violation` |
| モデルの mutant（段階を必ず進める） | O2 違反で検知（反例 6 状態） | `fm-tlc spec/NegCache.tla -c spec/mutant-no-dedup.cfg --expect violation` |
| 感度分析（O1・O2） | 両方「検知できる」 | `fm-sensitivity sensitivity.json` |
| 実装での再現（修正前 f6420af） | 2 本とも失敗（TTL 599,999 ms / 11 分後に false） | `pnpm exec vitest run test/browser-render-negative-race.test.ts` |
| 実装での回帰（修正後、追加 5 ケース含む計 7 本） | 7 本すべて合格 | 同上 |

## 外れた仮説

- HTML 以外（PDF・画像）で描画が発火して課金される: `Rejected by type filter <型>` は `unsupported_type` として確定的な失敗に入っており、発火しない（`src/utils/got.ts` の `HEDGED_FINAL_CATEGORIES`）。`Rejected by type filter undefined` は `bot_blocked` 扱いで発火するが、これは意図どおり

## 範囲と限界

- モデルは 1 ホスト・ジョブ 2 つ。期限は時刻でなく「有効な窓」に抽象化した（10 分の窓と長い窓のどちらが先に切れてもよい）
- 長い窓を 1 bit で抽象化しているため、実際の TTL 値（1 日 → 4 日 → 16 日 → 30 日。取得エラー側は最初だけ 1 時間、phase24.8）の計算はユニットテスト（`test/browser-render-negative-race.test.ts`）で補っている
- `clearBrowserRenderHostStrikes` との順序（救えた URL と救えなかった URL が同じ期間に混ざる）は、JSDoc の「期限は残す」の意図どおりとみなしてオラクルに入れていない
- LRU（2,000 件）からの追い出しと SQLite からの読み戻し、複数プロセスでの共有、日次上限・429 のクールダウンはモデルに入れていない
- `recordBrowserRenderFetchError`（`firstErrorAt` と 2 回目から描画の判定）はモデルに入れていない
- `markBrowserRenderHostUnrescuable` の早期 return 時に残存 `firstErrorAt` を `null` に戻す防御はモデルに入れていない（ユニットテストで補っている）
- 同じホストへの並行描画の重複（phase24.6 のホスト単位排他 `withBrowserRenderHostLock`）はモデルに入れていない
- Browser Run への直行（phase24.8 の `rescueStreak`・`directSince`・`normalProbeAt`）はモデルに入れていない（ユニットテストで補っている）
