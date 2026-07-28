# 進捗表

## 運用ルール

### タスク開始時
1. `.claude/Feedback.md` を読み、前回の改善アクションで未対応のものがあれば考慮する
2. 以下の手順で Markdown チェックリストを作成する
   1. 1ショットで作業できる範囲にサブタスクを分割する
   2. 並行作業できる粒度でさらに分割する
   3. 各サブタスクにテスト作成・統合テスト・Lint・ビルドが必要か検討し、必要なら追加する
   4. 必要に応じて 2.1〜2.3 を再帰的に適用する

### 作業中
3. サブタスク着手時に `- [x]` でチェックしていく。並列可能なタスクはコンテナオーケストレーションを利用する
4. 実装フェーズの最終サブタスク完了時、以下の知見を `/addf-knowhow` で記録する（既存 knowhow の更新も含む）:
   - **コーディング知見**: 実装中に発見した再利用可能なパターン、落とし穴、技術的判断とその根拠

### エージェント起動時の共通ルール
- エージェントチーム（TeamCreate）やサブエージェント（Agent）を作成するとき、各エージェントへのプロンプトに **最初に `/addf-knowhow-index` を実行する** よう指示を含めること
- これにより各エージェントがプロジェクトの知見ベースを把握した状態で作業を開始できる

### タスク完了時 — 品質検証

4. プロジェクトのビルド・Lint・タイプチェック・テストコマンドを実行する
   - プロジェクト固有のコマンドは [CLAUDE.repo.md](../../CLAUDE.repo.md#テスト) を参照
   - ADD フレームワークテスト: `bash .claude/tests/run-all.sh`
   - **失敗した場合 → 実装に差し戻す**。原因分析 → 修正 → 再実行
4.5. **ドキュメントと実装の突き合わせ**: 今回の変更に対応する文書・サンプル・設定例が更新されているかチェックする
   - 公開 API（`SummalyOptions` / `SummalyResult` / プラグインインターフェース等）の変更 → README, docs/Library.md, docs/Plugins.md
   - Fastify モード設定・運用機能の変更 → docs/SETUP.md, docs/deploy-examples/README.md
   - **設定ファイル example の更新**(特に修正漏れしやすい！)→ `config.example.toml`(ルート)と `docs/deploy-examples/summaly-config.example.toml`(デプロイ用)の **両方**。新規 TOML キー・デフォルト値変更・セクション追加すべて
   - 新規 / 変更されたユーザー向け機能 → CHANGELOG (unreleased セクション)
   - dev サーバ周りの変更 → dev/sample-urls.ts, dev/public/ の関連箇所
   - knowhow に値する設計判断 → docs/knowhow/ + docs/knowhow/INDEX.md
   - **見落としがあれば実装フェーズに差し戻す**。「実装は完成したがドキュメント未反映」の状態でレビューに進まない
4.6. **ノウハウ再確認 + 自己レビュー** (Stage 1 → Stage 2 への引き渡し前): 実装で確定した責務をキーワード化し、関連 knowhow を `addf-knowhow-filter` で再フィルタしてから自己レビューを行う
   - **発火条件**: 新規ファイル / 新規 export 関数を追加した場合、または既存ファイルに新しい責務カテゴリを足した場合(URL 処理 / 永続化 / 子プロセス spawn / セキュリティ境界 / 暗号処理 等)
       - S サイズ(バグ fix 1〜2 行等)で新規責務が無いことが明らかなら本ステップはスキップ可
   - **責務キーワードの抽出例**: 今回の変更を 1 文で説明し、その中で出てくる名詞句を keyword として書き出す
       - 例: 「URL から pathKey を導出して JSONL に永続化するキャッシュを実装した」→ "URL parsing", "JSONL 永続化", "LRU cache", "原子的ファイル置き換え"
   - **`addf-knowhow-filter` を起動**: 抽出した keyword を渡して関連 knowhow のパスと要約を取り寄せる(Plan 起点の knowhow pull とは別経路。Plan が想定していなかった責務を catch する目的)
   - **自己レビュー**: 取り寄せた各 knowhow について、「自分の実装が同じ落とし穴を踏んでいないか」を 1 つずつ照合する。落とし穴を踏んでいたら実装に差し戻して修正 → ビルド・Lint・テスト再実行
   - **Stage 2 (`addf-code-review-agent`) に渡せる品質に達したか自己判断する**: 「レビュー agent から指摘されそうな観点」を先に潰しておくことで、レビュー指摘との二重チェックになる(指摘があれば自分の見落とし、無ければ自己レビューが効いた、と学習可能)
5. `addf-code-review-agent` でコードレビューを実施する
6. `addf-contribution-agent` で ADD フレームワークへのコントリビューション候補を検出する
7. レビュー指摘への対応:
   - **Critical/High**: 必ずこのフェーズ内で修正する（先送り禁止）
   - **Medium**: 原則修正。先送りする場合は独立計画を起こす
   - **Low/Info**: Plan に記録し、必要に応じて独立計画で対応
   - **バグ分離**: 発見されたバグが現在のプランと関心事が異なる場合は、修正せずに新しいプラン（`docs/plans/`）を書き起こし、`TODO.md` に追加するのみで現在のプランを完了させる
   - 修正後、ビルド・Lint・テストを再実行して通過を確認する
8. 品質ゲートで得た知見を `/addf-knowhow` で記録する:
   - **品質ゲート知見**: レビューエージェントが検出したパターン（セキュリティ、コード品質、分離パターン違反等）のうち、他のタスクでも再発しうるもの

#### ノウハウ蓄積

9. 投入されたタスクのPlanに実装完了状況を反映する
10. タスク全体の総括知見を `/addf-knowhow` で記録する:
    - **タスク総括**: 計画と実装のギャップ、想定外だった点、次回同種タスクへの教訓。コーディング・品質ゲートで既に記録した知見と重複しないこと

#### フィードバック記録

11. `.claude/Feedback.md` にPlan, TODO, Progress推進エンジンの問題の記録・改善アクションを追記する。反映済みの項目は削除する
12. `.claude/Feedback.md` にプロジェクト進行上の問題の記録・改善アクションを追記する。反映済みの項目は削除する
13. Progress 推進エンジン自体に関するフィードバック・ノウハウがあれば、テンプレート（`.claude/templates/ProgressTemplate.addf.md`）の改善案を `.claude/Feedback.md` に記録する

#### アーカイブとコミット

14. `.claude/Progresses/YYYY-MM-DD-プラン名.md` にリネームして移動し、`.claude/templates/ProgressTemplate.addf.md` から新規の Progress.md を作成する
15. コミットする

---

## タスク

### phase20.2 — hedge 負の学習 + blocked ログ cap 通知 (docs/plans/phase20.2-hedge-negative-cache.md)

- [x] Step 1: 勝者なし抑制キャッシュ (src/utils/hedge-suppress.ts 新設 + got.ts 統合)
- [x] Step 2: 429 の扱い (通常 TTL + all_429 観測フィールド)
- [x] Step 3: 観測性 (pino ログ + JsonlAppender cap 警告)
- [x] TOML キー [scraping.fallback].hedgeSuppressTtlMs (config-loader + opts 伝搬 2 箇所)
- [x] テスト (TTL / LRU evict / champion 成功解除 / cap 警告)
- [x] ドキュメント (config example ×2 / SETUP.md / Library.md / CHANGELOG)
- [x] Stage 1 (build/eslint/typecheck/test) → Step 4.6 自己レビュー → Stage 2 レビュー → コミット

### phase20.3 — 経路学習キャッシュの host レベル昇格 (docs/plans/phase20.3-strategy-cache-host-promotion.md)

- [ ] Step 1: host レベルエントリ + 2 段 lookup (domain-strategy-cache.ts)
- [ ] Step 2: 昇格ロジック (異 pathKey × N 勝カウンタ)
- [ ] Step 3: 相互作用確認 (20.2 抑制 / bootstrap / skipRedirectResolution)
- [ ] テスト (昇格条件 / 非昇格 / invalidate 連動 / lookup 優先順位)
- [ ] ドキュメント (SETUP.md / Library.md / CHANGELOG)
- [ ] Stage 1 → Step 4.6 → Stage 2 レビュー → コミット
