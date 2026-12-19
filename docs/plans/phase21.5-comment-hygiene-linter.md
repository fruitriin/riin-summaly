# phase21.5 — コメント誘導 ESLint プラグイン (`comment-hygiene`) の導入

## 背景

`src/`・`bin/`・`dev/`・`tools/` を横断監査したところ、ADDF の phase 駆動開発を通じてコードコメント内に以下のような「作業履歴・ミニ ADR」が多数累積していることが判明した（12 行以上の長文コメントブロック **54 箇所**、`google-drive.ts` 18 件、`got.ts` 17 件、`sample-urls.ts` 14 件、`index.ts` 13 件、`domain-strategy-cache.ts` 11 件 等）:

- 作業履歴・レビュー番号の残骸（`W-1 review feedback`, `S-3`, `C-2`, `PR #2 review`, `Step 2b 後半 設計修正`, `followup #4`）
- 廃止・変更経緯の語り（「以前は X だったが phaseY.Z で Y に変えた」「旧仕様: …」）
- 1 ブロック内に複数 phase 番号が積み上がった変遷記述（`phase15.3 → 15.5 → 15.6`）
- 20〜30 行に及ぶ設計エッセイ（Misskey 側 UI 挙動解説、fail mode 変遷等）

これらは [CLAUDE.repo.md](../../CLAUDE.repo.md) の「コメント・ドキュメント内の phase 番号参照ルール」で手動整理対象としているが、人力・手動スキル運用だけでは新機能追加のたびに再発する。また、コード中に旧仕様や作業経緯が大量に混在すると、AI エージェントが現行仕様と誤認してコンテキストを混乱させる要因になる。

## ゴール

- 追加 npm 依存ゼロの **ローカル ESLint プラグイン** (`scripts/eslint-plugin-comment-hygiene.mjs`) を作成し、[eslint.config.js](../../eslint.config.js) に **`warn` レベル** で組み込む
- 違反を単に弾くのではなく、**「どこに引っ越すべきか（`DEPRECATED.md` / `docs/knowhow/` / `docs/plans/`）」を明示する誘導メッセージ** を出し、開発者・AI エージェントが `pnpm eslint` 実行時に自発的に整理できる仕組みにする
- `src/` に加え、`bin/`・`dev/` にもコメント系ルールのみを適用する（`test/` はテスト意図や再現条件の記述場所のため対象外）
- 既存コード全体に対して `pnpm eslint` を実測し、誤爆パターンを潰してルール精度を確定する（既存 54 箇所の引っ越しと `error` 格上げは次フェーズ [phase21.6-migrate-adr-comments.md](phase21.6-migrate-adr-comments.md) に分離）

## 非ゴール

- コメント自体を禁止すること（不変条件・罠の警告・WHY の簡潔な記述はコードのすぐ横に 1〜3 行で残す）
- 既存コード 54 箇所のコメント引っ越し作業および `error` 格上げ（レビュー負荷を分けるため **phase21.6** で実施）
- `test/` 配下のコメント長制限（テストケースの再現背景・意図説明は自由度を残す）
- Python (`fetch.py`) 向け独立リンタの構築（まずは TypeScript/JavaScript の ESLint 経路に集中）

## 設計詳細

### 1. ローカル ESLint プラグインの 4 ルール (`scripts/eslint-plugin-comment-hygiene.mjs`)

| ルール名 | 検出対象 | 誘導先とメッセージ方針 |
|:--|:--|:--|
| `comment-hygiene/no-worklog-markers` | レビュー指摘 ID (`W-1` / `S-3` / `C-2` / `M-1` 等)、`PR #\d+`、`review feedback`、`followup #\d+`、`Step \d+[a-z]?\s*(?:前半\|後半\|で\|の設計修正\|完了)`、`phaseX.Y で(追加\|修正\|導入\|変更\|削除)` | 作業履歴・レビュー番号はコードに残さず、現行の理由 (WHY) のみ書く（経緯は `docs/plans/` と `git log` へ） |
| `comment-hygiene/no-history-narrative` | `以前は.+だったが`、`旧仕様:`、`旧実装:`、`旧設計:`、`廃止済` 等の過去比較・廃止語り | 過去仕様との比較や廃止経緯は `DEPRECATED.md`（または `docs/plans/`）に移し、コードには現行の仕様のみ書く |
| `comment-hygiene/no-multiple-phase-refs` | 単一コメントブロック（連続 `//` 行または単一 `/* ... */`）内に 2 個以上の異なる `phaseX.Y` 言及 | 複数 phase の変遷は `docs/plans/` または `DEPRECATED.md` に集約し、索引は最新 1 件までにする |
| `comment-hygiene/max-block-lines` | 連続コメントブロックが上限（デフォルト `15` 行）を超過 | ミニ ADR 化しているため、設計背景は `docs/knowhow/` に切り出し、コードには「結論＋不変条件＋knowhow 参照 (1〜3 行)」のみ残す |

### 2. 誤爆防止ルール（`CLAUDE.repo.md` 種別 C・D との完全整合）
- **種別 C（単独 `phaseX.Y Step N` 索引）の許可**: `CLAUDE.repo.md:78`（「最新 1 個の phase 番号だけ残す。粒度は `phase14 Step 4` のように Step 単位」）と矛盾しないよう、`phase14 Step 4` のように phase 番号と対になった単独の索引表記は `no-worklog-markers` で **許可** する。検出対象は作業経緯を語る `Step 2b 後半 設計修正` / `Step 3 で配備` や `W-1` / `PR #2` / `followup #4` 等に限定する
- **種別 D（ファイルパス直リンク）の除外**: `docs/plans/phase14-...md` や `docs/knowhow/...md` 等のファイルパス参照内の `phase\d+` は `no-worklog-markers` / `no-multiple-phase-refs` のカウント対象から除外する
- **公開 API JSDoc の配慮**: `max-block-lines` は `@param` / `@returns` / `@example` / `@deprecated` などの JSDoc タグ行やコードフェンス行を除外して本文行数を数えるか、JSDoc 向けの上限オプション（例: `maxJsdocLines: 20`）を分離する
- **連続 `//` 行のグルーピング**: 空行を挟まない連続した `//` コメント行を 1 ブロックとして扱い、`/* ... */` との抜け漏れをなくす
- **意図的な例外**: どうしても残す必要がある場合のみ `// eslint-disable-next-line comment-hygiene/...` を明示理由付きで許容（濫用はレビューで確認）

### 3. `eslint.config.js` の適用範囲
- `src/**/*.ts`: 既存の TypeScript ルール群＋`comment-hygiene/*` 4 ルール（本 phase では `warn`）
- `bin/**/*.ts`・`dev/**/*.ts`: 型チェック必須ルールを避けつつ、専用 config エントリ（`tsParser` のみ・`project` なし）で `comment-hygiene/*` 4 ルールだけ適用可能にする

## 実装ステップ

### Step 1: ESLint プラグイン本体と `RuleTester` 単体テスト (S〜M)
- [ ] `scripts/eslint-plugin-comment-hygiene.mjs` に 4 ルールを実装（ESM、追加依存ゼロ）
- [ ] `test/comment-hygiene-linter.test.ts` を作成し、ESLint 標準の `RuleTester` で各ルールの陽性・陰性・誤爆防止ケース（種別 C の単独 `phase14 Step 4` 許可、`docs/plans/phase...` パス、JSDoc `@param`、連続 `//` グルーピング等）を検証

### Step 2: `eslint.config.js` 組み込み（`warn` で実測・チューニング） (S)
- [ ] `eslint.config.js` にプラグインを登録し、4 ルールを `warn` で有効化（`src/` + `bin/` + `dev/`）
- [ ] `pnpm eslint` を実行して既存コードの全検出箇所を確認・誤爆パターンをチューニング（結果を phase21.6 の作業リストへ引き継ぐ）
- [ ] `pnpm typecheck && pnpm build && SKIP_NETWORK_TEST=true pnpm test` 全通過を確認（`warn` のため `pnpm eslint` の exit code は 0 を維持）

## 検証

- `test/comment-hygiene-linter.test.ts` で 4 ルールの検出精度・種別 C/D 誤爆回避が自動検証されること
- `pnpm eslint` が既存コードの ADR / 履歴コメントを誘導メッセージ付きで `warn` 出力し、exit code 0 で終了すること

## サイズ見積もり

S〜M（リンタ実装＋`RuleTester`＋`warn` チューニングのみで 1 セッション未満）
