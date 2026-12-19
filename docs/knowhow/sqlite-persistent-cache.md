# `node:sqlite` によるオプトイン永続キャッシュ

phase22.3 で、Fastify モードのキャッシュに SQLite の L2 層を足した。実装は `src/utils/sqlite-cache.ts`、計画は `docs/plans/phase22.3-sqlite-persistent-cache.md` にある。

## 構成

- 順序は `L1 (inMemory LRU) → in-flight dedup → L2 (SQLite) → origin` とする。L2 で HIT したら、残りの TTL で L1 に書き戻す
- キャッシュキーと `Summary.url` は phase21.2 の `buildCacheKey` / `stripTrackingParams` を L1 と共有する。成功とエラーで TTL を分ける点も同じ
- `node:sqlite` は動的 import で読む。`sqlitePath` が未設定なら読み込まず、ファイルも作らない。追加の npm 依存はない
- 書き込み、`accessed_at` の更新、期限切れの削除、件数上限での LRU 追い出しは、デバウンスしてから 1 回のトランザクションでまとめて flush する。`onClose` で同期 flush してから `close()` する

## 落とし穴

- **Fastify プラグインの `done` を、同期的な例外の経路でも必ず 1 回呼ぶ。** `open()` を `.then(onFulfilled, onRejected)` で待つ形では、`onFulfilled` の中の `setup()` が投げた例外を誰も拾わない。`done` が呼ばれず、`ready()` が止まったまま Promise の reject が未処理で残る。オプションの検証は `open()` より前に済ませ、`setup()` は try/catch で囲む。DB を開いたあとに失敗したら、`close()` してから `done(e)` を呼ぶ
- **`DatabaseSync` は同期 API である。** ロックを待つあいだ、イベントループごと止まる。`busy_timeout` は短く（500 ms）し、1 プロセス 1 ファイルの運用を前提にする
- **キャッシュファイルには URL とプレビュー内容が残る。** 親ディレクトリは 0700 で作り、DB 本体と `-wal` / `-shm` は 0600 にする。`mkdirSync` の `mode` が効くのは新しく作るディレクトリだけである。`chmod` に失敗したら 1 回だけ警告し、処理は続ける
- **スキーマは `PRAGMA user_version` で版を管理する。** キャッシュは捨ててよいデータなので、版が一致しなければ移行はしない。トランザクションの中で表を作り直す
- **DB の破損や I/O エラーが起きたら、stderr に 1 回だけ警告して L2 を止める。** L1 と origin だけで動き続ける
