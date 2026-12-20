# オラクル: Browser Run のネガティブキャッシュ（救えなかったホストを外す期間）

## 対象

- 対象: `src/utils/browser-render-fallback.ts` の `markBrowserRenderHostUnrescuable` / `markBrowserRenderHostNegative` / `clearBrowserRenderHostStrikes` / `recordBrowserRenderFetchError` / `isBrowserRenderHostNegative` と、`src/index.ts` の `tryBrowserRenderFallback`
- 真実の源: コミット e909e36・a5fe500 のメッセージと JSDoc、および phase24.3 の計画書
  - 「描画しても救えなかったホストを 1 日 → 4 日 → 16 日 → 30 日と外す」（e909e36）
  - 「Worker の一時的な失敗（thin 起因・`503 quota_unavailable`）はメモリ上で 10 分だけ外す」「救えなかった回数は増やさず、SQLite にも書かない」（同上、JSDoc）
  - 「fetch_error 起因の Worker 失敗（`503 quota_unavailable` 以外）は段階的 TTL で外す」（a5fe500）
  - 「回数を増やすのは、前の段階的 TTL の期限が切れているときだけにする。同じホストの URL がキューに並んで続けて描画されたとき、1 回の事象で TTL の段階が 2 段進まないようにするため」（JSDoc）
- 決めた人・日付: Claude（文書から抽出）、2026-12-20。phase24.3 で O2 の強化・`quota_unavailable`・`fetch_error` 経路を反映

## バグの種類

| ID | バグの種類 | 安全性 / 活性 | 品質目標 | 出どころ |
| --- | --- | --- | --- | --- |
| O1 | 救えなかった事象（thin 再薄口 / fetch_error 失敗）を記録したあと、そのホストが「救えなかったとき用の長い期間」で外されていない（一時的な失敗用の 10 分しか外されない） | 安全性 | 必須 | 文書（コミットメッセージ） |
| O2 | 同じ長い窓の中で（`Clear` や `ExpireLong` でリセットされる前に）`strikes` が 2 回以上進み、TTL の段階が二重に進む | 安全性 | 必須 | 文書（JSDoc） |

O1 の「長い期間」は TTL(strikes) = min(1 日 × 4^(strikes-1), 30 日)。Worker の一時的な失敗（10 分）とは別物として扱う。
O2 は 1 ステップの恒真式にしないよう、ゴースト変数 `bumpsThisLongWindow`（`Clear` / `ExpireLong` で 0 に戻る累計）が常に `<= 1` であることを検査する。

## 環境の仮定

- 描画（`executeRenderRequest`）は `serialQueue` で直列化される。1 度に描画中のジョブは 1 つ
- 発火トリガーは `thin` または `fetch_error`。`thin` の Worker 失敗と `fetch_error` の `503 quota_unavailable` は一時的な 10 分の窓を付け、`fetch_error` のその他の Worker 失敗は `markBrowserRenderHostUnrescuable` を呼ぶ
- 救えたかどうかの判定と記録（`tryBrowserRenderFallback` の `parseGeneral` → `mark*` / `clear*`）は直列キューの外で行われる。`parseGeneral` は favicon の HEAD 検証などで await するので、その間に次のジョブの描画が始まり、終わりうる
- 期限切れは時間の経過として、いつでも起きうる（10 分の窓と長い窓はどちらが先に切れてもよい）
