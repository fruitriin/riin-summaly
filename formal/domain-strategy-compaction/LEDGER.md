# 台帳: `DomainStrategyCache` の compaction による破棄済み bootstrap 復活

調べた日: 2026-12-20。対象コミット: `f0c13a8`（発見時）→ `phase24.2` で修正（ブランチ `fix/phase24.2-domain-strategy-compaction-tombstone`）
手順: `/Users/riin/workspace/formal-bughunt` のツールキット

## ファイル

| ファイル | 中身 |
| --- | --- |
| `ORACLE.md` | バグ種別 B1〜B3 とオラクルの出どころ |
| `DomainStrategyCompaction.tla` | `recordFailure` / `recordSuccess` / `doCompact` / `loadJsonl`（再起動）の最小モデル（メモリ上 `inMemTombstones` 方式と 1 対 1 対応） |
| `current.cfg` / `fixed.cfg` / `sanity-reach.cfg` / `mutant-*.cfg` | TLC 設定 |
| `traces/current-resurrection.json` | `current.cfg` の反例（5 状態、1 ワーカー固定） |
| `sensitivity.json` | B1〜B3 の感度分析 |
| `../../test/formal-domain-strategy-compaction.test.ts` | TLC 反例をもとに修正後の挙動（破棄維持・解除・上限・既存 JSONL 互換・権限 0600 維持）を検証する回帰テスト |

---

## DSC-COMPACT-001: 破棄済み bootstrap エントリが compaction + 再起動で復活する

- **主張（ドメインの言葉）**: 連続失敗が閾値に達して破棄された bootstrap エントリは、その後に `recordSuccess`（または host 昇格）が呼ばれない限り、保持上限（30 日 / 1000 件）内であれば compaction とプロセス再起動を経ても復活しない。
- **バグの種類**: B1（`ORACLE.md`）
- **オラクルの出どころ**: 文書 + 確認済み（`docs/knowhow/domain-strategy-cache.md` L48-60、`src/utils/domain-strategy-cache.ts`、`docs/plans/phase24.2-domain-strategy-compaction-tombstone.md`）
- **実装の観察**:
  - 修正前 `src/utils/domain-strategy-cache.ts`: `doCompact()` が `Array.from(this.map.values())` のみで runtime JSONL を書き換えており、`this.map` から削除済みの破棄済みマークが消失していた。
  - 修正後 `src/utils/domain-strategy-cache.ts`: メモリ上に `invalidated: Map<string, DomainStrategyEntry>` を保持し（`this.map` とは排他）、`recordFailure` 閾値到達・`loadJsonl` 閾値到達行で登録、`recordSuccess`・`maybePromoteHost` 昇格・`loadJsonl` ライブ行・`clear` で解除する。`doCompact()` は `[...this.map.values(), ...this.invalidated.values()]` を既存 `DomainStrategyEntry` JSON 形式のまま `RUNTIME_FILE_MODE`（`0o600`）で書き出す。肥大化防止のため保持期間 30 日（`DEFAULT_TOMBSTONE_TTL_MS`）と件数 1000 件（`DEFAULT_TOMBSTONE_MAX_ENTRIES`）の上限を設け、上限超過・期限切れのマークは compaction で落とす（その場合のみ次回再起動時に bootstrap エントリが再試行のため復活しうる）。
- **モデル**: `DomainStrategyCompaction.tla`, `NoBootstrapResurrection`, `DisjointLiveAndTombstone`
- **環境の仮定**: キー 1 個（`k1`）、`Threshold = 2`、`CompactAfter = 2`、bootstrap に `k1 -> proxy` あり、I/O 成功、再起動前後で閾値不変、保持上限（30 日 / 1000 件）内
- **機械の結果**:
  - `current.cfg`: 違反あり（`NoBootstrapResurrection`、反例 5 状態）
  - `fixed.cfg`: 違反なし（27 状態を全探索、全安全性不変条件 + `DisjointLiveAndTombstone`）
  - `sanity-reach.cfg`: 違反あり（`ReachabilitySanity`、反例 3 状態 — 空虚でないことを確認）
- **範囲**: 有限（キー 1 個・`Threshold = 2`・`CompactAfter = 2`・保持上限内）
- **方法**: TLC（`fm-tlc`）+ Vitest での実装回帰テスト
- **感度**:
  - B1: 検知できる（`model/current_drop_tombstone`）
  - B2: 検知できる（`model/no_threshold_delete`）
  - B3: 検知できる（`model/drop_live_on_compact`）
- **反例（witness）** (`traces/current-resurrection.json`):
  1. `Init`: bootstrap から `k1 -> proxy (failures=0)` を読み込み、`diskEntries` は空、`invalidated = {}`
  2. `RecordFailure("k1")`: `failures=1`、`appends=1`
  3. `RecordFailure("k1")`: 閾値到達で `inMem` から削除、`diskEntries` に tombstone（`failures=2`）書き込み、`invalidated = {"k1"}`、`appends=2`
  4. `Compact`: （修正前）`inMem` に無い `k1` の tombstone が `diskEntries` から消失、`appends=0`
  5. `Restart`: （修正前）`diskEntries` が空なので bootstrap の `k1 -> proxy (failures=0)` が復活（`NoBootstrapResurrection` 違反）
- **実装での検証**: `test/formal-domain-strategy-compaction.test.ts`（TLC 反例再生・自動 `setImmediate` compaction・`recordSuccess` 解除・host 昇格解除・保持期間上限・件数上限・`clear()`・既存 JSONL 互換・`0o600` 権限維持の全ケースがパス）
- **ドメインへの質問**:
  - 破棄済みマークの上限（既定 30 日 / 1000 件、TOML 非公開）で確定（2026-12-20 確認済み）。
- **判断**: バグとして修正（phase24.2: メモリ上の `invalidated` Map で破棄済みマークを保持し `doCompact()` で書き出す。上限は 30 日 / 1000 件・TOML 非公開。`clear()` では `invalidated` と `hostPromotion` を両方クリアする。r2 で `maxTombstones`・`tombstoneTtlMs`・`now` を内部向け型 `DomainStrategyCacheInternalOptions` へ分離）
- **固定（lock）**: `SKIP_NETWORK_TEST=true pnpm test`、`fm-tlc formal/domain-strategy-compaction/DomainStrategyCompaction.tla -c formal/domain-strategy-compaction/fixed.cfg --expect ok`

## 付帯観察（モデル外）

- `clear()` で `this.hostPromotion` も併せて消すように修正した（`map` / `invalidated` クリア後に古い部分票だけが残って次回昇格するのを防ぐため）。
- 起動時に `consecutiveFailureThreshold` を引き上げた場合、旧閾値で書かれた tombstone 行が `loadJsonl()` の `>= this.consecutiveFailureThreshold` を満たさなくなり、破棄済みエントリがライブエントリとして読まれる影響が、修正後は保持期間（30 日）中ずっと残るぶん長くなる（**未検証**）。

思いつかなかった種類のバグは、この検査では何にも守られていない。
