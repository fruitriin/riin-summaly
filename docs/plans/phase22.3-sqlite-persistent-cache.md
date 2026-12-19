# phase22.3 — `node:sqlite` によるオプトイン永続キャッシュ

## 背景

現在の Fastify モードの LRU キャッシュ（`[summaly.cache].inMemory = true`）はプロセス内メモリのみのため、デプロイ・設定変更・VPS 再起動のたびにキャッシュが空になる。
再起動直後は人気記事やタイムライン上の既存リンクへのプレビュー要求がすべてキャッシュ MISS になり、origin への再アクセス・hedge 発火・レイテンシ悪化が起きる。

Node.js 22.5+ には外部依存・ネイティブビルド不要の `node:sqlite` (`DatabaseSync`) が標準組み込みされているため、追加 npm パッケージゼロで軽量なディスク永続キャッシュ（L2 キャッシュ）を実装できる。

## ゴール

- `[summaly.cache].sqlitePath`（デフォルト未設定 = 無効）を設定した場合のみ、`node:sqlite` を用いた **L2 ディスク永続キャッシュ** を有効化する
- 読み取りは「L1 インメモリ LRU → L2 SQLite → origin」、書き込みは「L1 即時＋L2 遅延バッチ」の 2 層構成にし、同期 API である `DatabaseSync` がイベントループをブロックし続けないようにする
- **`inMemory = false` で `sqlitePath` のみを設定した場合も SQLite 単独キャッシュとして動作** する（`emitCacheHeader = true`、SQLite HIT 時は `X-Cache: HIT`）。ただし毎リクエストの同期 SQLite 読み出しを避けるため、ドキュメント上で `inMemory = true` 併用を推奨と明記する
- L2 でも `expires_at` 検査および成功 (`cacheMaxAge`) / エラー (`cacheErrorMaxAge`) の TTL を厳密に適用し、既存 `inMemoryCache: false` かつ `sqlitePath` 未設定時の挙動を完全に維持する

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
- イベントループ保護（`DatabaseSync` 同期 I/O 対策）:
  - **読み取り**: L1 (`inMemoryCache`) HIT 時は SQLite に一切触らない。L1 MISS 時（または `inMemory = false` 時）のみ同期 `SELECT` を 1 回実行する
  - **L2 HIT 時の TTL 検査**: `expires_at <= now` なら MISS 扱いとして期限切れ削除キューへ積む。`kind === 'error'` エントリにも `cacheErrorMaxAge * 1000` の TTL を適用して `expires_at` を計算する
  - **遅延バッチ書き込み**: `set`（新規格納）・`accessed_at` 更新・期限切れ削除・`maxEntries` 超過 `prune` は即時同期書き込みせず、メモリ上の保留キューへ積んで短いデバウンス（50〜100ms、`setTimeout`）で 1 トランザクション (`BEGIN ... COMMIT`) にまとめて flush する
  - **シャットダウン時 flush とクラッシュ許容**: Fastify `onClose` / `shutdown()` で保留キューを同期 flush してから `db.close()` する。**ハードクラッシュ（SIGKILL / 電源断）時に直近数十 ms の未 flush 書き込みが失われることはキャッシュの性質上許容する**（仕様として明記）
- 容量管理:
  - `[summaly.cache].sqliteMaxEntries`（デフォルト `50000`）を超過したら、一定間隔（例: 100 書き込みごと）でバッチトランザクション内に期限切れ削除＋`accessed_at` 古い順からの追い出しを含める
  - ディスク I/O エラーや DB 破損時は stderr に 1 回警告して安全にスキップ（リクエスト処理を止めない）
- セキュリティ / プライバシー:
  - キャッシュファイルには過去プレビュー URL が含まれるため、ファイル作成時のパーミッション推奨（`chmod 600`）を `docs/SETUP.md` に明記
  - `bin/summaly-server.ts` の `shutdown()` で flush＋`db.close()` を呼んで WAL を安全にクローズ

### 2. TOML 設定スキーマ (`bin/config-loader.ts`)
```toml
[summaly.cache]
# sqlitePath = "/var/cache/summaly/cache.sqlite"  # 省略時は無効（インメモリのみ）。inMemory = true との併用を推奨
# sqliteMaxEntries = 50000
```
- `SummalyOptions` に `sqliteCachePath?: string` / `sqliteCacheMaxEntries?: number` を追加
- `inMemory = false` かつ `sqlitePath` 指定時は、L2（SQLite）単独キャッシュとして有効化する（`emitCacheHeader = cache != null || sqliteCache != null || inFlight != null`）

### 3. キャッシュキー共有
- phase21.2 の `buildCacheKey()`（トラッキングパラメータ除外）および `stripTrackingParams(summary.url)` を L1 / L2 共通で使用（SQLite へもトラッキング除去済み `url` を格納）

## 実装ステップ

### Step 1: `src/utils/sqlite-cache.ts` 実装 (S〜M)
- [x] `SqliteSummaryCache` クラス実装（`get` 時の `expires_at` 検査、遅延バッチ `set` / `accessed_at` / `prune`、`flush()`、`close()`、動的 import、WAL、エラー時グレースフルデグレード）

### Step 2: `src/index.ts`・`bin/config-loader.ts`・`bin/summaly-server.ts` 統合 (S〜M)
- [x] Fastify プラグイン内で L1 (LRU) → L2 (SQLite) の 2 層ルックアップを統合（L2 HIT 時は残り TTL で L1 へ書き戻し、`X-Cache: HIT` を返す。`inMemory = false` 単独動作もサポート）
- [x] L2 の成功エントリに `cacheMaxAge`、エラーエントリに `cacheErrorMaxAge` の TTL を適用
- [x] Fastify `onClose` フックで `flush()` → `close()` を確実に実行
- [x] `bin/config-loader.ts` に `sqlitePath` / `sqliteMaxEntries` を追加（`expectKnownKeys` 反映）

### Step 3: テスト・ドキュメント・品質ゲート (S)
- [x] `test/sqlite-cache.test.ts` 追加（永続化・再オープン後の HIT・`expires_at` 失効・error エントリの `cacheErrorMaxAge` TTL・遅延バッチ flush・`maxEntries` 追い出し・DB 破損/書き込み不可時のフォールバック）
- [x] `test/index.test.ts` に Fastify 再起動シミュレーション（別インスタンスで同 `sqlitePath` を開いて `X-Cache: HIT`、`inMemory: false` + `sqlitePath` 単独動作）テストを追加
- [x] `config.example.toml` / `docs/SETUP.md` / `CHANGELOG.md` 更新・全検証通過

## 検証

- Fastify インスタンス A で取得 → close → 新規インスタンス B で同 URL を取得したとき origin へアクセスせず `X-Cache: HIT` が返ること
- `sqlitePath` 未設定時は `node:sqlite` が一切ロードされず既存挙動と同一であること

## サイズ見積もり

M（1 セッションで完結可能）

## 実装完了状況

2026-12-20 に完了した。Antigravity が実装し、Claude Code がレビューと取り込みを担当した。検証結果は 933 件成功・1 件スキップである。

- `SqliteSummaryCache`（`src/utils/sqlite-cache.ts`）を追加した。`node:sqlite` の動的 import、WAL、遅延バッチ書き込み、`onClose` での同期 flush を備え、`sqlitePath` が未設定なら DB を開かない
- レビュー（r1）の指摘 5 件を r2 で修正した
  - High: `setup()` が例外を投げると `done` が呼ばれず、Promise の reject が未処理のまま残っていた。オプション検証を `open()` の前に移し、`setup()` を try/catch で囲んで、例外時は `close()` してから `done(e)` を呼ぶ
  - Medium: 親ディレクトリを 0700、DB 本体と `-wal` / `-shm` を 0600 に制限する（キャッシュに URL とプレビュー内容が残るため）
  - Medium: `busy_timeout` を 3000 ms から 500 ms に下げた。同期 API なので、待つあいだイベントループが止まる。1 プロセス 1 ファイルの運用を前提にし、SETUP.md に書いた
  - Medium: `PRAGMA user_version` でスキーマのバージョンを確かめ、一致しなければ表を作り直す
  - Low: healthcheck が `sqlitePath` の placeholder を起動時に検出する
- 方針からの変更はない
