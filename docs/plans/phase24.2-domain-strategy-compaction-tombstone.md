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

## 完了状況（2026-12-20）

- 完了。9cd761c（破棄済みマークの保持・compaction での書き出し・形式検証の取り込み・回帰テスト）と a6f0ee3（レビュー対応）。Antigravity とのペア開発で実装し、Claude が Stage 2 レビュー、phase21〜23 の実装セッションがデグレ確認（デグレなし）
- 上限は保持 30 日・1000 件で確定し、TOML には出さない（同梱の bootstrap は 9 行で、上限で落ちても 3 回の失敗で再破棄されるため）
- レビュー対応（Medium）: 上限とテスト用の時刻関数が公開の `DomainStrategyCacheConfig` に入り、`src/index.ts` で渡されないまま公開 API に見えていたため、内部用の `DomainStrategyCacheInternalOptions` に移した
- 記録のみ（Low）: 起動時に `consecutiveFailureThreshold` を引き上げたときの影響が残る期間が延びる（LEDGER・knowhow に記載）。デプロイ直後、30 日超の古い破棄済み行は最初の compaction で落ち、次の再起動で bootstrap が再試行として復活しうる（想定内）。`clear()` で `hostPromotion` も消すようにした（呼び出し元はテストのみ）
