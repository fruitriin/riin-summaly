# オラクル: `DomainStrategyCache` の compaction と再起動

## 対象

- 対象: `src/utils/domain-strategy-cache.ts`（`recordFailure`, `recordSuccess`, `loadJsonl`, `doCompact`）
- 真実の源: 文書（`docs/knowhow/domain-strategy-cache.md` L48-60、および `src/utils/domain-strategy-cache.ts` L313-315 のコメント「次回起動時のロードで `loadJsonl` が『この pathKey は破棄済み』と認識して bootstrap の値を上書き削除する」）
- 決めた人・日付: Antigravity（2026-12-20、提案のみ・オーナー未確認）

## バグの種類

| ID | バグの種類（ドメインの言葉で） | 安全性 / 活性 | 品質目標 | 出どころ |
| --- | --- | --- | --- | --- |
| B1 | 連続失敗で破棄された bootstrap エントリが、その後の `recordSuccess` なしに compaction と再起動を経ると復活する | 安全性 | 必須 | 文書 |
| B2 | `consecutiveFailures >= consecutiveFailureThreshold` に達したエントリが in-memory マップに残留する | 安全性 | 必須 | 文書 |
| B3 | `recordSuccess` で上書き登録した runtime 戦略が、compaction と再起動を経ると消失し bootstrap 値に戻る | 安全性 | 必須 | 文書 |

## 環境の仮定

- bootstrap JSONL には検証対象キーのエントリ（戦略 `"proxy"`、`consecutiveFailures: 0`）が存在する
- runtime JSONL の書き込み（`appendFileSync`）および compaction の置き換え（`writeFileSync` + `renameSync`）は成功する（I/O エラー時の挙動は対象外）
- 再起動の前後で `consecutiveFailureThreshold` は同一とする

## オラクルの確かめ方

- B1 具体例（バグ）: bootstrap に `example.com -> proxy` がある状態で 2 回連続失敗（閾値 2）して破棄し、`forceCompaction()` の後に再起動すると、`example.com -> proxy` が復活している
- B1 具体例（正常）: 同じ操作で compaction を挟まずに再起動すると、`example.com` は `lookup` で `undefined` のまま
- B3 具体例（正常）: `recordSuccess('example.com', 'default')` の後に compaction と再起動を行っても、`example.com -> default` が維持される
