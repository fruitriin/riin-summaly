# phase21.3 — favicon `HEAD` 検証のホスト単位キャッシュ

## 背景

`parseGeneral()` ([src/general.ts](../../src/general.ts)) は汎用パスのすべてのプレビューリクエストで `getIcon()` を呼び、favicon URL へ毎回 `HEAD` リクエストを送信している。
oEmbed 取得と `Promise.all` で並列実行されているものの、以下のムダが発生している:

1. 同じニュースサイト・ブログの別記事を連続プレビューするたびに、毎回同じ `/favicon.ico` へ `HEAD` を叩く
2. favicon だけ別 CDN ホストにある場合や応答が遅いサーバの場合、`getIcon()` がリクエスト全体のテールレイテンシを引きずる
3. `/favicon.ico` が 404 やタイムアウトするサイトに対しても毎回再試行してしまう

## ゴール

- favicon の `HEAD` 検証結果（`{ href, contentType } | null`）を **解決済み favicon URL（origin + pathname）単位** で軽量な in-memory LRU キャッシュに保持し、2 回目以降の `HEAD` 往復を省略する
- 失敗（404 / タイムアウト / 非画像）も短めの TTL でネガティブキャッシュし、遅い/壊れた favicon による遅延連鎖を防ぐ

## 非ゴール

- favicon 画像バイナリ自体のキャッシュやプロキシ配信
- 永続化（プロセス再起動で空になって問題ないため in-memory のみ）

## 設計詳細

### 1. `src/utils/icon-cache.ts`
- `LRUCache`（既存依存 `lru-cache` を利用）ベースのモジュールキャッシュ（上限 1000 件）
- キー: 解決済み favicon URL（`origin + pathname`、クエリ付きバージョン文字列があれば含めるか URL 全体からフラグメント除去）
- TTL:
  - 成功時: 1 時間 (`3_600_000` ms)
  - 失敗 (`null`) 時: 10 分 (`600_000` ms)
- 進行中の同一 favicon URL に対する簡易 in-flight 共有（並列バーストで同じ `/favicon.ico` へ 10 本同時に `HEAD` が飛ばないようにする）
- テスト隔離用に `resetIconCache()` を export

### 2. セキュリティ・挙動境界
- **キャッシュキーは解決済み favicon URL のみで確定**（`head()` は `auxReqOpts` で UA を受け取るが、favicon の有無・MIME タイプが UA で変わることはほぼないため UA はキーに含めない）
- **`setAgent()` 設定時の扱い（SSRF 境界保護）**:
  - `setAgent()` はプライベート IP ガードを無効化するプロキシ用途 API のため、外部 agent 経由で取得した favicon 結果が通常経路へ漏洩するのを防ぐ必要がある
  - **`setAgent()` 呼び出し時に `resetIconCache()` を連動実行する**
  - **外部 agent が設定されている間（`isExternalAgentSet() === true`）は favicon キャッシュを完全にバイパス**し、通常どおり `head()` を直接呼ぶ
- テスト隔離のため `resetIconCache()` を export し、既存テストでキャッシュ汚染が起きないよう整備
- Fastify モード / ライブラリモード両方で透過的に効く

## 実装ステップ

### Step 1: `src/utils/icon-cache.ts` 実装 (S)
- [x] `getCachedIcon(targetUrl, fetcher)` + `resetIconCache()` を実装（LRU + 成功/失敗別 TTL + in-flight dedup）

### Step 2: `src/general.ts`・`src/utils/got.ts` への組み込み (S)
- [x] `parseGeneral()` 内の `getIcon()` を `getCachedIcon()` 経由に変更（`isExternalAgentSet()` が `true` のときはバイパス）
- [x] `src/utils/got.ts` の `setAgent()` 内で `resetIconCache()` を呼ぶよう連動

### Step 3: テスト・ドキュメント・品質ゲート (S)
- [x] `test/icon-cache.test.ts` に単体テスト追加（HIT / MISS / 失敗ネガティブキャッシュ / TTL 失効 / in-flight 共有 / maxEntries evict）
- [x] `test/index.test.ts` に統合テストを追加（同一ホスト 2 記事目で `/favicon.ico` への `HEAD` が 1 回のみ、`setAgent()` 設定中はバイパス＋切替時にリセット）
- [x] 既存テストが favicon キャッシュで汚染されないことを確認（必要箇所に `resetIconCache()`）
- [x] `CHANGELOG.md` 更新・全検証通過

## 検証

- 同一ドメインの異なる 2 ページを連続取得した際、HTML は 2 回取得されるが `/favicon.ico` への `HEAD` は 1 回のみで完了すること
- `/favicon.ico` が 404 を返すサイトで 2 回目以降 `HEAD` が飛ばないこと

## サイズ見積もり

S（半セッションで完結可能）

## 実装完了状況（2026-12-20）

- 完了。実装は Antigravity、レビューと完了処理は Claude Code が行った（`a5f61ad`、レビュー対応 `f6bf3e7`）
- 方針からの変更: 失敗の保持時間を 2 段にした。応答が 4xx（408・429 を除く）の恒久失敗は計画どおり 10 分、タイムアウト・ネットワークエラー・408・429・5xx の一時失敗は 60 秒（`ICON_CACHE_TRANSIENT_FAILURE_TTL_MS`）。一時的な障害で同じホストの全ページのサムネイルが 10 分消えるのを防ぐため（レビュー r1 の M-1）
- レビュー記録: `.claude/logs/review-phase21.3-r1.md`（REQUEST_CHANGES）、`.claude/logs/review-phase21.3-r2.md`（APPROVE）
- 記録だけにした指摘: 返す `href` にフラグメントが残ることがある（キャッシュのキーはフラグメントを除く）。favicon の URL にフラグメントが付くことはまれなので対応しない
