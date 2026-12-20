# phase24.2 — 経路学習キャッシュの compaction で破棄済みマークを消さない

## 背景

2026-12-20 の形式検証（TLA+、Antigravity 会話 84dfac2e）で見つかったバグ。成果物は `worktrees/formal-bughunt-agy/formal/domain-strategy-compaction/` と `test/formal-domain-strategy-compaction.test.ts`。

- `recordFailure()` は閾値到達で `this.map` から消し、閾値到達行（破棄済みマーク）を runtime JSONL に追記する。`loadJsonl()` はこの行で bootstrap を打ち消す
- `doCompact()` は `this.map` の中身だけで runtime JSONL を書き換えるので、破棄済みマークが消える。その後に再起動すると bootstrap のエントリが復活する（TLC の反例 5 状態、実装でも再現）
- phase14 の意図は「N 連続失敗で破棄したエントリは、bootstrap で復活させない」（phase14〜23 を実装したセッションの確認、2026-12-20）

## ゴール

- 破棄済みマークを compaction 後も残す。破棄したキーに `recordSuccess` が来たら、マークは不要になる
- マークがたまり続けないよう、保持期間か件数の上限を付ける（上限を超えたマークを落とすと bootstrap が復活しうるので、その扱いを計画どおりに文書化する）

## 制約（デグレ防止）

- 本番は 2026-12-20 17:31 から `runtimePath=/var/lib/summaly/domain-strategy.jsonl` で永続化を始めている。ファイルの形式を変えるなら、既存の行（いまの `DomainStrategyEntry` の JSON）をそのまま読めること
- f4c17f2 で runtime JSONL を 0600・ディレクトリを 0700 で作るようにした。compaction の tmp ファイルの mode（`RUNTIME_FILE_MODE`）を変えない
- 起動時に閾値を引き上げたとき、古い閾値で書かれたマークの扱いが変わる点（付帯観察）は、今回の修正で悪化させない。直さない場合は LEDGER に未検証として残す

## 実装ステップ

1. 破棄済みマークをメモリ上で保持する（例: `invalidated: Map<pathKey, 破棄した時刻>`）。`recordFailure` の閾値到達で登録、`recordSuccess` で解除、`loadJsonl` の閾値到達行で登録する
2. `doCompact()` で、生きているエントリに加えて保持中の破棄済みマークを書き出す。保持期間か件数の上限を超えたものは落とす
3. `clear()` で破棄済みマークも消す（`hostPromotion` を消さない点は付帯観察。直すかどうかは判断して報告する）
4. 形式検証の成果物（`formal/domain-strategy-compaction/`）を取り込み、`test/formal-domain-strategy-compaction.test.ts` を修正後の正しい挙動を assert する回帰テストに書き換える
5. `docs/knowhow/domain-strategy-cache.md` と CHANGELOG（unreleased）を更新する

## 検証

`pnpm typecheck` / `pnpm eslint` / `pnpm build` / `SKIP_NETWORK_TEST=true pnpm test`、および `fm-tlc formal/domain-strategy-compaction/DomainStrategyCompaction.tla -c fixed.cfg --expect ok`
