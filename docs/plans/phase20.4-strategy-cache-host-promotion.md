# phase20.4 — 経路学習キャッシュの host レベル昇格 (短縮 URL / per-item ドメイン対策)

## 背景 — 本番 256 時間分の journal ログ + 経路学習キャッシュ実体の突き合わせ

経路学習キャッシュ (phase14) の pathKey は「host + パス先頭 1〜2 セグメント」で、
短縮 URL やアイテムごとに一意なパスを持つサイトでは**リンクごとに別 pathKey になり学習が永遠に効かない**。

実測 (2026-07-18〜07-29 の 256h):

| ドメイン | 勝者あり hedge 回数 | 毎回の勝者 | 原因 |
|---|---:|---|---|
| redd.it | 224 | proxy | pathKey が `redd.it/1t75r8m` のように**個別 ID を含む** |
| shindanmaker.com | 173 | fallback_ua | 診断ごとに一意なパス |
| ko-fi.com | 64 | fallback_ua | ユーザーごとに一意なパス |
| www.patreon.com + patreon.com | 67 | proxy | 同上 |
| flip.it | 38 | fallback_ua | 短縮 URL |

本番の `/var/cache/summaly/domain-strategy.jsonl` を確認すると、redd.it は 224 回 proxy 勝利を
繰り返しているにもかかわらず `"pathKey":"redd.it/1t75r8m"` という**エントリが 1 件あるだけ**だった。
毎リクエストが cache miss → hedge race やり直し (= 4 経路発火) になっており、phase18 の
「1 回で promotion」が host 単位では全く効いていない。

## ゴール

同一 host で同じ strategy が繰り返し勝つ場合、**host レベルのエントリに昇格**して以降のリクエストを
cache hit fast path (champion = 学習済み経路の単発) に乗せる。redd.it / shindanmaker / ko-fi 級の
サイトで hedge race が毎回走る無駄 (勝者あり分だけで 600 件超/256h × 残り 3 経路) を解消する。

## 非ゴール

- pathKey 導出ロジック自体の変更 (既存エントリとの互換を壊さない。host レベルは**別レイヤの fallback** として追加)
- bootstrap JSONL への host エントリ手動追加だけで済ませること (redd.it 等は自動学習で獲得させ、
  将来の同型サイトにも自動で効く仕組みにする)

## 実装ステップ

### Step 1: host レベルエントリと 2 段 lookup (M)

- [x] `src/utils/domain-strategy-cache.ts` の lookup を「pathKey 完全一致 → miss なら host のみ key」の
  2 段に拡張。host エントリの key 形式は既存 JSONL と衝突しない形 (例: `"redd.it"` — パスセグメント
  なしの素の host。既存 `groupKeyOf` は最低 `host/` 形式を返すか確認し、衝突しない表現を選ぶ)
- [x] 永続化 (JSONL append)・invalidate (N 連続失敗) は既存エントリと同じ機構に乗せる

### Step 2: 昇格ロジック (M)

- [x] host ごとに「直近の勝者 strategy と、**異なる pathKey での**連続勝利回数」を追跡
  (in-memory カウンタで十分。同一 pathKey の再勝利はカウントしない — 昇格は「パスが違っても
  同じ経路が勝つ」ことの証拠に基づく)
- [x] 同一 strategy が異なる pathKey で N 回 (default: 3) 勝ったら host レベルエントリを書き込む
- [x] 昇格後は cache hit fast path で champion = 学習済み strategy の単発リクエストになる
  (hedge は champion 失敗 / 閾値超過時のみ = 既存挙動)
- [x] host エントリが N 連続失敗で invalidate されたら昇格カウンタもリセット

### Step 3: 相互作用の確認 (S)

- [x] phase20.3 (勝者なし抑制キャッシュ) と併存させたときの評価順序を明確化:
  抑制中でも host エントリの champion は発火する (抑制は challenger fan-out のみに効く) こと
- [x] プラグイン側で strategy を直接指定するケース (yodobashi 等 bootstrap 由来) と衝突しないこと
- [x] `skipRedirectResolution` 系プラグインの URL が host レベル学習に混入しても害がないこと

### Step 4: テスト + ドキュメント + 品質ゲート (S〜M)

- [x] 昇格条件 (異 pathKey × N 勝) / 非昇格 (同一 pathKey 反復では昇格しない) / invalidate 連動 /
  2 段 lookup の優先順位の unit test
- [x] docs/SETUP.md の経路学習キャッシュ説明 + docs/Library.md + CHANGELOG
- [x] `pnpm build` / `pnpm eslint` / `pnpm typecheck` / `pnpm test` + レビュー agent

## 検証 (本番デプロイ後、運用者範囲)

- 1 週間後に `/var/cache/summaly/domain-strategy.jsonl` に `redd.it` (host レベル) エントリが
  生成されていること、journal の `hedge race fired` で redd.it / shindanmaker / ko-fi の件数が
  激減していることを確認

## サイズ見積もり

M (AI 実装で 1 セッション内。Step 2 の「異なる pathKey での勝利」追跡が設計の中心)

## 実装結果メモ (2026-07-29)

- **方針からの変更 (Step 1 が不要と判明)**: lookup は既に specific → general の 2 段
  (`pathKeysOf` が host を末尾に含み、`lookup()` が順に走査する) だった。学習が効かなかった真因は
  **記録側が常に specific key (1-seg pathKey) にしか書かない**こと。実装は記録側の昇格フック
  (`maybePromoteHost`、`recordSuccess` 末尾から同期呼び出し) のみで、lookup 変更ゼロ
- 昇格閾値 `HOST_PROMOTION_THRESHOLD = 3` はコード側固定 (TOML キー追加なし)。レビュー S-1 で
  「`DomainStrategyCacheConfig` から設定可能にする拡張」が将来負債として提案された (必要になったら対応)
- default 勝利は昇格させない + tracker リセット (「default が時々通る host」は昇格の証拠を積ませない)
- 既存 host エントリ (bootstrap 由来等) は `map.has(host)` ガードで上書きしない
- `www.redd.it` と `redd.it` は別 host 扱い (pathKeysOf の既存粒度を踏襲)。実トラフィックが分散する場合は
  bootstrap 側でのエイリアス対応が将来の検討事項 (レビュー S-4)
- レビュー対応: W-1 (SETUP.md 未更新) → host 昇格の段落追記。S-2 (bare host 直接成功時の部分票掃除) /
  S-3 (pathKey 形式前提の JSDoc 明示) → 適用済
