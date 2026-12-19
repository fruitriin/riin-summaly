# phase22.3 — `node:sqlite` によるオプトイン永続キャッシュ

## 背景

現在の Fastify モードの LRU キャッシュ（`[summaly.cache].inMemory = true`）はプロセス内メモリのみのため、デプロイ・設定変更・VPS 再起動のたびにキャッシュが空になる。
再起動直後は人気記事やタイムライン上の既存リンクへのプレビュー要求がすべてキャッシュ MISS になり、origin への再アクセス・hedge 発火・レイテンシ悪化が起きる。

Node.js 22.5+ には外部依存・ネイティブビルド不要の `node:sqlite` (`DatabaseSync`) が標準組み込みされているため、追加 npm パッケージゼロで軽量なディスク永続キャッシュ（L2 キャッシュ）を実装できる。

## ゴール

- `[summaly.cache].sqlitePath`（デフォルト未設定 = 無効）を設定した場合のみ、`node:sqlite` を用いた **L2 ディスク永続キャッシュ** を有効化する
- 読み取りは「L1 インメモリ LRU → L2 SQLite → origin」、書き込みは「L1 + L2」の 2 層構成にし、ホットキーのレイテンシを悪化させない
- `cacheMaxAge` / `cacheErrorMaxAge` の TTL、`X-Cache: HIT` 契約、既存 `inMemoryCache: false` 時の挙動を完全に維持する

## 非ゴール

- Redis / Memcached 等の外部キャッシュサーバ対応
- 複数 summaly プロセス間の分散キャッシュ同期（1 プロセス 1 SQLite ファイル前提、WAL モードで安全に運用）
- `node:sqlite` が利用できない古い Node 環境での動作強制（未設定なら `node:sqlite` をそもそも import しない動的 import 設計）

## 設計詳細

### 1. スキーマと操作 (`src/utils/sqlite-cache.ts`)
- 動的 import (`await import('node:sqlite')`) により、未設定時は実験警告すら出さない
- PRAGMA 設定: `journal_mode = WAL`, `synchronous = NORMAL`, `busy_timeout = 3000`
- テーブル定義:
  ```sql
  CREATE TABLE IF NOT EXISTS summary_cache (
    cache_key TEXT PRIMARY KEY,
    kind TEXT NOT NULL,           -- 'ok' | 'error'
    payload TEXT NOT NULL,        -- JSON 文字列
    expires_at INTEGER NOT NULL,  -- unix ms
    accessed_at INTEGER NOT NULL  -- LRU 追い出し用 unix ms
  );
  CREATE INDEX IF NOT EXISTS idx_summary_cache_expires ON summary_cache(expires_at);
  CREATE INDEX IF NOT EXISTS idx_summary_cache_accessed ON summary_cache(accessed_at);
  ```
- 容量管理:
  - `[summaly.cache].sqliteMaxEntries`（デフォルト `50000`）を超過したら、一定間隔（例: 100 書き込みごと）で期限切れ削除＋`accessed_at` 古い順からバッチ削除
  - ディスク I/O エラーや DB 破損時は stderr に 1 回警告して安全にスキップ（リクエスト処理を止めない）
- セキュリティ / プライバシー:
  - キャッシュファイルには過去プレビュー URL が含まれるため、ファイル作成時のパーミッション推奨（`chmod 600`）を `docs/SETUP.md` に明記
  - `bin/summaly-server.ts` の `shutdown()` で `db.close()` を呼んで WAL を安全にクローズ

### 2. TOML 設定スキーマ (`bin/config-loader.ts`)
```toml
[summaly.cache]
# sqlitePath = "/var/cache/summaly/cache.sqlite"  # 省略時は無効（インメモリのみ）
# sqliteMaxEntries = 50000
```
- `SummalyOptions` に `sqliteCachePath?: string` / `sqliteCacheMaxEntries?: number` を追加

### 3. キャッシュキー共有
- phase21.2 の `buildCacheKey()`（トラッキングパラメータ除外）を L1 / L2 共通で使用

## 実装ステップ

### Step 1: `src/utils/sqlite-cache.ts` 実装 (S〜M)
- [ ] `SqliteSummaryCache` クラス実装（`get`, `set`, `prune`, `close`、動的 import、WAL、エラー時グレースフルデグレード）

### Step 2: `src/index.ts`・`bin/config-loader.ts`・`bin/summaly-server.ts` 統合 (S〜M)
- [ ] Fastify プラグイン内で L1 (LRU) → L2 (SQLite) の 2 層ルックアップを統合（L2 HIT 時は L1 へも書き戻し、`X-Cache: HIT` を返す）
- [ ] Fastify `onClose` フックで SQLite を確実にクローズ
- [ ] `bin/config-loader.ts` に `sqlitePath` / `sqliteMaxEntries` を追加（`expectKnownKeys` 反映）

### Step 3: テスト・ドキュメント・品質ゲート (S)
- [ ] `test/sqlite-cache.test.ts` 追加（永続化・再オープン後の HIT・TTL 失効・error キャッシュ・`maxEntries` 追い出し・DB 破損/書き込み不可時のフォールバック）
- [ ] `test/index.test.ts` に Fastify 再起動シミュレーション（別インスタンスで同 `sqlitePath` を開いて `X-Cache: HIT` になる）テストを追加
- [ ] `config.example.toml` / `docs/SETUP.md` / `CHANGELOG.md` 更新・全検証通過

## 検証

- Fastify インスタンス A で取得 → close → 新規インスタンス B で同 URL を取得したとき origin へアクセスせず `X-Cache: HIT` が返ること
- `sqlitePath` 未設定時は `node:sqlite` が一切ロードされず既存挙動と同一であること

## サイズ見積もり

M（1 セッションで完結可能）
