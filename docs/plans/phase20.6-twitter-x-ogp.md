# phase20.6 — twitter (X) プラグインの取得元を X 本体の OGP に切り替える

> 状態: **完了 (2026-12-19)**。本番サーバからの疎通確認とデプロイは運用者側

## 背景

X の投稿プレビューが取れなくなった。取得元の `cdn.syndication.twimg.com` が、正規のトークンと Referer を付けても 403 を返すようになっていた (4 投稿 x 2 UA すべて)。

| 取得元 | 結果 | 取れる情報 |
|---|---|---|
| `cdn.syndication.twimg.com` (これまで) | **403** | なし |
| X 本体 (`SummalyBot` UA) | 200 | OGP なし |
| X 本体 (`Twitterbot/1.0` UA) | 200。存在しない投稿は 404 | 本文、画像 1 枚 (複数画像は合成)、センシティブ判定 |
| FxTwitter / vxTwitter の API | 200 | 本文、全画像の URL、動画サムネイル、センシティブ判定 |

センシティブな投稿 6 件を `Twitterbot/1.0` UA で取得すると、すべてに `<meta name="rating" content="adult">` が付き、画像はアバターに差し替えられていた。この meta は `parseGeneral` が既に `sensitive: true` として扱う。

## 方針

`Twitterbot/1.0` UA に固定して X 本体を取得し、`parseGeneral` に渡す。`icon` / `sitename` は従来の固定値、`player` は null のまま (Misskey の「ポストを展開する」と重複するため)。トークン算出 (`calcToken`) と専用のパーサは削除する。

### 方針からの変更

最初は FxTwitter → vxTwitter → X 本体の順に試す方式で実装した ([t1nyb0x/riin-summaly#2](https://github.com/t1nyb0x/riin-summaly/pull/2))。X 本体ではセンシティブ判定ができないと考えたためだが、実際にセンシティブな投稿を調べると判定できた。第三者に投稿 ID とサーバの IP を渡さずに済み、実装も小さくなるので、X 本体だけにした。

## 変わること

- `medias[]` を返さない。複数画像の投稿は、X が合成した 1 枚が `thumbnail` になる
- `title` が `<表示名> on X` から X の `og:title` になる (`lang` に応じた表記)
- X がこの UA への応答をやめると取れなくなる。その場合は FxTwitter / vxTwitter が候補になる (実装は上記の PR を参照)

## ステップ

- [x] プラグインの書き換えとテスト (`test/plugin-twitter.test.ts`)
- [x] 実際の X で確認: テキスト / 複数画像 / 動画 / センシティブ / 存在しない投稿
- [x] ドキュメント: README / Plugins.md / Library.md / CHANGELOG / knowhow / dev sample / TODO
- [ ] 本番サーバの IP から OGP が返ることの確認 (運用者側)
