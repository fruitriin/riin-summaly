# favicon 検証結果のキャッシュ（icon-cache）

`parseGeneral()` の favicon `HEAD` 検証は、解決済みの favicon URL ごとに `src/utils/icon-cache.ts` の LRU キャッシュで共有する。設計は [docs/plans/phase21.3-favicon-host-cache.md](../plans/phase21.3-favicon-host-cache.md) を参照。

## 失敗は 2 段の保持時間に分ける

- 失敗を一律に長く覚えると、一時的な障害（タイムアウト・5xx・429・接続リセット）で、同じホストの全ページから favicon と、それを代わりに使う `thumbnail` が消える
- 恒久失敗（4xx。ただし 408 と 429 を除く）だけ長く（10 分）、それ以外は短く（60 秒）保持する
- 判定には既存の `StatusError.isPermanentError` をそのまま使える。`getResponse()` は `Got.HTTPError` を `StatusError` に変換して投げるので、`head()` の 404 は `StatusError` として届く。例外の型を確かめずに `instanceof StatusError` で分けると、全部が一時失敗に倒れることがあるので、変換箇所を必ず読む
- fetcher は `{ value, transient }` を返し、キャッシュ側がその印で TTL を選ぶ。fetcher が例外を投げたときは一時失敗として扱う

## テストの落とし穴

- **lru-cache@11 は時計を読み込み時に固定するので、vitest の fake timer で TTL を進められない**。TTL のテストは実タイマーで書き、「まだ有効」の確認には CI の負荷を見込んだ余白（数百 ms）を取る。余白が 100ms 程度だと、イベントループが止まったときに落ちる
- **Fastify の `app.get()` は HEAD にも応答する**。テストサーバで favicon へのリクエスト回数を数えるときは `req.method === 'GET'` / `'HEAD'` で分けないと、回数がずれる
- **`got.js` を部分モックしているテスト（`plugin-twitter.test.ts`）には、新しく export した関数（`isExternalAgentSet`）も足す**。足さないと `general.ts` の import が undefined になる
- モジュールシングルトンのキャッシュは、テスト間で状態が残る。`afterEach` で `resetIconCache()` を呼ぶ

## worktree を置いたままの本体でテストを実行するとき

`worktrees/` 配下の別ブランチのテストまで vitest が拾い、ポート 3060 の取り合いで大量に失敗していた（件数が数倍になるのが目印）。`vitest run test/` のパス指定は部分一致なので `worktrees/*/test/` にも当たる。`vitest.config.ts` の `test.exclude` に `worktrees/**` を足して解消した（2026-12-20）。
