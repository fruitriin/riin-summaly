# オラクル: `HedgeSuppressCache` × `hedgedRace` × `isFinalError`

## 対象

- 対象: `src/utils/got.ts`（L360-504）、`src/utils/hedged-fetch.ts`（L195-413）、`src/utils/hedge-suppress.ts`
- 真実の源: 文書 + 推測（`docs/plans/phase20.3-hedge-negative-cache.md` は「全経路がブロック・429・タイムアウト等で失敗するホストの無駄撃ち抑止」が目的、`src/utils/got.ts` L41-55 は `not_found` / `unsupported_type` 等を URL 単位の確定エラーと定義。URL 確定エラーで他 URL を巻き添えにしないという性質は実装からの推測を含み、最終判断はオーナー未確認）
- 決めた人・日付: Antigravity（2026-12-20、提案のみ・オーナー未確認）

## バグの種類

| ID | バグの種類（ドメインの言葉で） | 安全性 / 活性 | 品質目標 | 出どころ |
| --- | --- | --- | --- | --- |
| B1 | 単一の URL 確定エラー（404 / 410 / `unsupported_type` 等）により、challenger で取得可能な正常 URL がホスト抑制に巻き込まれて失敗する | 安全性 | 必須 | 文書・推測 |
| B2 | ホストの全経路が非 final error（429 / 503 等）で失敗しても抑制が登録されず、無駄撃ちが止まらない | 安全性 | 必須 | 文書 |

## 環境の仮定

- ホストの通常状態（`challenger_ok`）では、`default` UA が全 URL に `403`（非 final error、`bot_blocked`）を返し、challenger（例: `fallback_ua`）が正常 URL に `200`、死んだ URL（`/dead`）に `404`（final error、`not_found`）を返す
- ホスト障害状態（`all_down`）では、全経路が非 final error（429 / 503）を返す
- `champion`（`default`）は抑制中も単独発火する

## オラクルの確かめ方

- B1 具体例（バグ）: 初期状態で `/good` が `fallback_ua` で成功するホストに対し、先に `/dead`（`default` 403 → `fallback_ua` 404）を要求した直後に `/good` を要求すると、ホスト全体が抑制されて `/good` が 403 で失敗する
- B1 具体例（正常）: `/dead` の失敗原因に URL 固有の final error が含まれるためホスト抑制を登録せず、直後の `/good` は `fallback_ua` で成功する
- B2 具体例（正常）: 全経路が非 final error（429 / 503）で失敗したときはホスト抑制が登録される
