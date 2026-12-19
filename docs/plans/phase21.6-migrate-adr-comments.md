# phase21.6 — 既存 ADR・経緯コメントの引っ越しと `comment-hygiene` ルールの `error` 格上げ

## 背景

[phase21.5-comment-hygiene-linter.md](phase21.5-comment-hygiene-linter.md) で導入する `comment-hygiene/*` 4 ルールを `warn` で走らせると、既存のコードベースにある長文ミニ ADR・作業履歴・複数 phase 変遷コメント（約 54 ブロック）が検出される。
リンタ本体実装と既存 54 箇所の文章整理を 1 つのフェーズに混ぜると差分が巨大化してレビューしづらいため、本 phase に分離して実施する。

## ゴール

- phase21.5 の `warn` 出力をすべて解消する（ロジック変更ゼロ、コメント整理とドキュメント引っ越しのみ）
- 失われてはいけない設計背景・制約（Misskey `MkUrlPreview.vue` 挙動、HTTP 層 vs Summary 層記録の理由、fail mode 変遷等）を該当する `docs/knowhow/*.md` または `DEPRECATED.md` に不足なく移設する
- コード側には「現行仕様・不変条件・罠警告（1〜3 行）＋参照先 1 行」だけを残す
- 警告 0 件を確認したうえで、[eslint.config.js](../../eslint.config.js) の `comment-hygiene/*` 4 ルールを `warn` → **`error`** に格上げし、再発を CI・品質ゲートで構造的に防ぐ

## 非ゴール

- 実行ロジック・型・テストケースの意味変更（コメント・ドキュメント整理のみに徹する）

## 実装ステップ

### Step 1: 設計背景の棚卸しと `docs/knowhow/`・`DEPRECATED.md` への移設 (S〜M)
- [x] `pnpm eslint` の `comment-hygiene/*` 警告一覧を出力し、対象ファイルをグループ分け
- [x] 以下の長文ミニ ADR について、`docs/knowhow/` / `DEPRECATED.md` に既に十分な記述があるか照合し、不足している知見だけを追記する:
  - `src/plugins/google-drive.ts`（Misskey `MkUrlPreview.vue` 縦動画固定 px 挙動、Drive `/preview` 制約）
  - `src/utils/domain-strategy-cache.ts`（HTTP 層 vs Summary 層記録の理由、bootstrap 解決戦略）
  - `src/utils/parse-failure-log.ts`（エラー分類ポリシー詳細）
  - `src/utils/got.ts` / `src/index.ts` / `src/plugins/{nitori,amazon,syosetu,kakuyomu}.ts` / `dev/sample-urls.ts`

### Step 2: ソースコード側コメントの圧縮（ロジック変更ゼロ） (M)
- [x] 作業履歴・レビュー番号マーカー（`W-1`, `S-3`, `PR #2`, `followup #4`, `Step 2b 後半` 等）を削除
- [x] 過去仕様との比較・廃止語りを削除し、現行の仕様・不変条件・罠警告（1〜3 行）＋参照リンクのみに整理
- [x] `git diff --ignore-all-space` で実行コード行が 1 行も変わっていないことを確認

### Step 3: `error` 格上げ・ドキュメント同期・品質ゲート (S)
- [x] `eslint.config.js` の `comment-hygiene/*` 4 ルールを `error` に格上げ
- [x] `CLAUDE.repo.md` / `CHANGELOG.md` を更新
- [x] `pnpm typecheck && pnpm eslint && pnpm build && SKIP_NETWORK_TEST=true pnpm test && bash .claude/tests/run-all.sh` 全通過

## 検証

- 意図的に `// W-1 review feedback` や 20 行コメントを置いたときに `pnpm eslint` が引っ越し先付きのエラーを出して非 0 終了すること
- 既存コード全体の `pnpm eslint` が 0 errors / 0 warnings で通ること
- 実行ロジックの差分が 0 であること

## 前提・依存

- **phase21.5（`comment-hygiene` リンタ実装と `warn` チューニング）の完了が前提**

## サイズ見積もり

M（ドキュメント照合＋コメント圧縮のみ、1 セッション）

## 実装完了状況

2026-12-20 完了（riin-summaly に取り込み。テストは 906 件成功・1 件スキップ、`pnpm eslint` は 0 errors / 0 warnings）。

- phase21.5 時点の警告 36 件（14 ファイル）をすべて解消し、`comment-hygiene/*` 4 ルールを `error` に上げた
- `git diff --ignore-all-space` で src / bin / dev のコメント・空行以外の変更行が 0 件であることを Claude も確認した
- 未文書化だった背景を追記した: image-dimensions の防御不変条件（`docs/knowhow/embed-endpoint-design.md`）、Amazon Prime Video の `head > title` 限定フォールバック（`docs/knowhow/amazon-url-normalization.md`）
- `CLAUDE.repo.md` は .gitignore 対象のため、本体側で「機械チェック」の段落を追記した（コミット対象外）
