# phase25.1 — 観測ログ集計 CLI（`pnpm analyze-logs`）

## 背景

`hedge race fired`（phase18.1 / phase20.3）、`browser render`（phase24.7）、`summaly error`（phase11.8 / phase19.2）、`parse-failures.jsonl` / `parse-failures-blocked.jsonl`（phase10.1 / phase11.6）と、本番改善に必要な構造化ログが出そろった。

現状は改善候補や効果測定を見るたびに `journalctl -u summaly -o cat | jq ...` を手組みしており、以下のような定点観測に手間がかかっている。

- Browser Run の予算を消費している `unrescuable` / `failed` 上位ホストと、見送り理由の内訳
- `hedge race fired` の勝者なし率・経路別勝率、`bootstrap JSONL` 昇格候補
- `error` レベル（＝ summaly 自身のバグ規約）の発生有無と `category` 別分布
- プラグイン化候補・迂回候補の上位ドメイン

## ゴール

- `bin/analyze-logs.ts`（`pnpm analyze-logs`、`package.json` の `files` 対象外）を追加し、pino JSONL（stdin またはファイル）と `parse-failures*.jsonl` を横断集計して Markdown / JSON レポートを出力する
- 入力に未サニタイズ URL が混じっていても、出力にはクエリ・認証情報・シークレットを一切出さない

## 非ゴール

- 常駐ダッシュボードや HTTP エンドポイントの追加（プライバシーリスク回避のためファイル / stdin 集計のみ）
- ログ収集エージェントや systemd timer の設定変更
- 本番ログの自動改変・自動 `bootstrap JSONL` 書き換え

## 設計

### 1. CLI インターフェース

```bash
# journalctl から直接パイプ
sudo journalctl -u summaly --since "7 days ago" -o cat | pnpm analyze-logs --top 20

# ファイル指定 + JSON 出力
pnpm analyze-logs \
  --pino /tmp/summaly.jsonl \
  --parse-failures /var/log/summaly/parse-failures.jsonl \
  --blocked /var/log/summaly/parse-failures-blocked.jsonl \
  --since 2026-12-14T00:00:00Z \
  --format json \
  --top 20
```

| オプション | 説明 | 既定値 |
|:--|:--|:--|
| `--pino <path>` | pino JSONL ファイルパス（省略時は stdin、他ファイルのみ指定時はスキップ） | stdin |
| `--parse-failures <path>` | プラグイン候補 JSONL パス（任意） | なし |
| `--blocked <path>` | 迂回候補 JSONL パス（任意） | なし |
| `--top <N>` | 各ランキングの上位件数（正整数） | `20` |
| `--format <markdown\|json>` | 出力形式 | `markdown` |
| `--since <ISO8601>` | 指定時刻以降の行だけを集計（`time` / `ts` フィールドで判定） | なし |

### 2. 集計項目

1. **Browser Run（`msg === "browser render"`、`browser_render` オブジェクト）**
   - `trigger` × `outcome` 件数（`rescued` / `unrescuable` / `failed` / `skipped`）
   - Worker 実呼び出し回数（`outcome != "skipped"` かつ `shared !== true`）
   - `shared: true` の件数と比率
   - 見送り・失敗 `reason` 別件数（`skipped_before_execute` は `error` の内訳も併記）
   - `browser_ms` 合計・平均・中央値（共有行を除く）
   - `unrescuable` / `rescued` / `failed` の上位ホスト（ホスト名単位）
2. **Hedged race（`msg === "hedge race fired"`）**
   - 発火件数、勝者なし率（`winner` なし）
   - 経路別勝利回数（`default` / `fallback_ua` / `proxy` / `curl_cffi` / `home_relay`）
   - `suppress_registered` / `suppress_all_429` 件数
   - `bootstrap JSONL` 昇格候補（同一ホストで非 `default` 経路が繰り返し勝利しているホスト）
3. **エラー観測（`msg === "summaly error"`）**
   - `level`（`info` / `warn` / `error` / `fatal`）別件数
   - `err.category` / `err.statusCode` 別件数
   - `level >= 50`（`error` / `fatal`）のサマリ一覧（`err.type`・サニタイズ済み URL・件数）
4. **パース失敗 JSONL（任意入力）**
   - `parse-failures.jsonl`: `reason`（`thin` / `throw`）別件数、上位 `key`
   - `parse-failures-blocked.jsonl`: `category` 別件数、カテゴリ別上位ホスト

### 3. 安全性・堅牢性

- **逐次ストリーム処理**: `node:readline` で 1 行ずつ処理し、数百 MiB のログでもメモリを圧迫しない（集計はホスト・キー単位のカウンタ Map のみ保持）
- **不正行耐性**: JSON パース不能な行や想定外スキーマの行（`journalctl` の非 JSON 混在行など）は異常終了させず、壊れた行カウンタに加算してスキップする
- **プライバシー**: 出力に載せる URL は `sanitizeUrlForLog` 相当（またはホスト名・`pathKey`）のみとし、クエリ・fragment・認証情報・シークレットを出さない。入力ログの `err.message` 等に URL クエリが含まれていても出力前に削るか種別名だけに留める
- **配置**: `bin/analyze-logs.ts` に置き、`tsconfig.dev.json` の型チェック対象に含める（`built/` には混ぜない）

## 実装ステップ

1. `bin/analyze-logs.ts` を実装（純粋関数として集計器を export し、テスト容易化）
2. `package.json` の `scripts` に `"analyze-logs": "tsx bin/analyze-logs.ts"` を追加
3. `test/analyze-logs.test.ts` を追加
   - 各セクション（Browser Run / hedge / error / parse-failures / blocked）の集計値検証
   - `shared: true` が Worker 実呼び出し回数と `browser_ms` 合計から除外されること
   - `--since` フィルタ、`--top` 制限、`--format json` / `markdown` の出力形式
   - 壊れた JSON 行が混在しても落ちずにスキップ件数を数えること
   - 入力に `?token=secret` を含む URL があっても出力に含まれないこと
4. `docs/SETUP.md` の観測関連セクションに `pnpm analyze-logs` の使い方を追記し、`CHANGELOG.md`（unreleased）に追記

## 検証

- `pnpm typecheck`
- `pnpm eslint`
- `pnpm build`
- `SKIP_NETWORK_TEST=true pnpm test`

## 前提・依存

- phase24.7（`browser render` info ログ）完了済み
- phase25.3 の Step 0 実測でこの CLI をそのまま活用できる

## サイズ見積もり

S〜M（1 セッションで完結可能）

## 運用者の作業

なし。必要なときに `journalctl -u summaly -o cat | pnpm analyze-logs` を実行するだけ。
