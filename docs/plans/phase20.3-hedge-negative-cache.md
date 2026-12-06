# phase20.3 — hedge 負の学習 (勝者なし抑制キャッシュ) + blocked ログ cap 通知

## 背景 — 本番 256 時間分 (2026-07-18〜07-29) の journal ログ分析結果

phase18 の hedged fallback は「経路問題だけのサイトを自動救援する」目的では機能しているが
(勝者あり 2,682 件: fallback_ua 1,040 / proxy 1,009 / default 483 / curl_cffi 150)、
**hedge fire 13,049 件のうち 79% (10,367 件) は全経路失敗**で終わっている。
1 回の hedge fire は最大 4 経路に発火するため、256 時間で**約 3〜4 万件の無駄なアウトバウンドリクエスト**を
生んでいる。勝者なし hedge のドメイン別 top:

| ドメイン | 勝者なし件数 | 全経路の失敗理由 |
|---|---:|---|
| playing-games.com | 3,448 | socket hang up (完全 block。phase11.9 当時は fallback UA で救えたが悪化) |
| skeb.jp | 785 | **全経路 429 Too Many Requests** (curl_cffi 経由でも 429) |
| www.wsj.com | 487 | 401 (ハードペイウォール、構造的に救援不能) |
| www.cbc.ca | 396 | socket timeout 20s |
| www.minenest.com | 395 | (同上系) |

構造原因: 経路学習キャッシュ (phase14) は**勝者を覚えるが「全経路ダメだった」ことを覚えない**。
そのため playing-games.com には毎リクエスト 4 経路 × (timeout なら 20 秒) を払い続ける。

### 特に skeb.jp の 429 は倫理・実利の両面で問題

skeb.jp は IP 単位の rate limit を敷いており、**hedge の 4 連射が 429 を自ら悪化させる**逆効果構造。
skeb はこのインスタンスのユーザーが頻繁に貼るサイト (重複リクエスト top も skeb) なので、
outbound IP のレピュテーション悪化は将来の完全 block を招きかねない
([docs/knowhow/outbound-ip-reputation.md](../knowhow/outbound-ip-reputation.md) の問題意識と同根)。

### 付帯問題: blocked JSONL が cap 到達で黙って止まっている

`parse-failures-blocked.jsonl` は 10 MiB cap (`DEFAULT_JSONL_MAX_BYTES`) に到達し、
**2026-07-07 から記録が silent skip されている** (thin 側は正常稼働中)。`JsonlAppender` は仕様通りだが、
cap 到達が無通知のため運用者が気付けない。

## ゴール

1. 「全経路失敗したホスト」を短 TTL で記憶し、期間中は **champion 1 経路のみ発火・challenger fan-out を抑制**する。
   無駄アウトバウンドを約 8 割削減し、429 サイトへの多重リクエストをやめる
2. `JsonlAppender` の cap 到達を 1 回だけ警告し、運用者が気付けるようにする

## 非ゴール

- 負の学習の JSONL 永続化 (in-memory で十分。再起動でリセットされても初回 1 burst で再学習される)
- champion 自体の抑制 (サイト復活の検知経路として champion は常に発火させる。最悪ケースでも
  phase18 以前の単発リクエストと同じ挙動に戻るだけで、正しさは劣化しない)
- playing-games.com 等の個別サイト対応 (本機構で汎用的に吸収する)

## 実装ステップ

### Step 1: 勝者なし抑制キャッシュ (M) — 完了

- [x] `src/utils/got.ts` (hedge orchestration 周辺) に in-memory の抑制マップを追加:
  `Map<host, { suppressedUntil: number; consecutiveAllFail: number }>`
  - TTL は `[scraping.fallback].hedgeSuppressTtlMs` (default 3,600,000 = 1h) で設定可能に
  - エントリ数上限 (例 1,000、LRU 風 evict) で無制限成長を防ぐ ([docs/knowhow/observability-parse-failure-log.md](../knowhow/observability-parse-failure-log.md) の LRU 風 Map パターン)
- [x] hedge race が **勝者なし**で終わったとき、該当 host を抑制マップに登録
- [x] hedge fire 判定の直前に抑制マップを参照し、抑制中なら challenger fan-out を skip
  (champion のみ発火。champion 成功時はエントリを即削除 = サイト復活の自動検知)
- [x] `Date.now()` ベースの TTL 判定。テストでは fake timer (`vi.useFakeTimers`) で検証

### Step 2: 429 の扱い (S) — 完了

- [x] 全経路の失敗が 429 だった場合は TTL を長め (例 3 倍) にする **か**、通常 TTL のままにするかを
  実装時に判断 (skeb 実測: 1h TTL でも 4 連射が 1 時間 1 回になり 785 件 → 約 10 件/日に減る。
  まずは通常 TTL で十分な可能性が高い)
- [x] `categorizeError` で 429 を `bot_blocked` から独立させるか (`rate_limited` 新設) は
  **観測性の改善として検討**。分離する場合は phase19.2 と同じ同期箇所チェックリスト
  (LOG_LEVEL_BY_CATEGORY / FILTERED_CATEGORIES / HEDGED_FINAL_CATEGORIES / docs/Library.md) を回す

### Step 3: 観測性 (S) — 完了

- [x] 抑制エントリ作成時に pino info で 1 行出す (`hedge_suppressed: true, host, until, all_429: bool`)。
  抑制中の skip はログに出さない (毎リクエストのノイズになるため)
- [x] `JsonlAppender.append` の cap 到達時 (`bytes >= maxBytes` への遷移時) に stderr へ 1 回だけ
  `[summaly][<label>] JSONL cap reached (<path>, <maxBytes> bytes) — 以降の記録は skip されます。ローテーション + 再起動で再開` を出す
  (I/O エラー抑制と同じ 1 回限りパターン)

### Step 4: テスト + ドキュメント + 品質ゲート (S〜M) — 完了

- [x] 抑制の発火 / TTL 失効 / champion 成功での解除 / LRU evict の unit test
- [x] cap 到達警告の unit test (`blockedJsonlMaxBytes` を小さくして検証)
- [x] config.example.toml **両方** + docs/SETUP.md + docs/Library.md + CHANGELOG
- [x] `pnpm build` / `pnpm eslint` / `pnpm typecheck` / `pnpm test` + レビュー agent

## 検証 (本番デプロイ後、運用者範囲)

- 1 週間後に journal で `hedge race fired` の件数と勝者なし率を再集計。
  期待値: 勝者なし hedge が 10,367 件/256h → 数百件/256h オーダー (抑制 TTL ごとの 1 burst のみ)
- skeb.jp の URL が (rate limit 緩和により) 単発では取れるようになるかを観察

## サイズ見積もり

M (AI 実装で 1 セッション内。Step 1 の hedge orchestration への組み込み位置の見極めが最も手間)

## 実装結果メモ (2026-07-29)

- **方針からの変更 (Step 1)**: TTL 判定は fake timer ではなく `now` 引数注入方式にした (`isSuppressed(host, now)` /
  `register(host, ttl, all429, now)`)。fake timer より単純で、`Date.now()` はデフォルト引数に閉じ込めた
- **方針からの変更 (Step 2)**: 429 の TTL 延長はせず通常 TTL を採用 (1h ごとに 1 burst なら skeb 785 件/256h → 約 10 件/日)。
  `all429` は観測フィールド (`suppress_all_429`) としてのみ記録
- **Step 3 付帯**: `hedgedRace` の `hedgeFired` を `challengers.length > 0` ベースに修正。challenger 0 件の
  champion 単独 race (抑制中) が「hedge race fired」ログに誤って乗らない契約をテストで固定
- **レビュー対応**: W-1 (all429 未テスト) → 全経路 429 / 混在 (429+403) の統合テスト 2 件追加。
  S-1 (`hedgeSuppressed` が write-only) → フィールド削除。S-3 (空 hostname ガード) → 適用。
  S-4 (SETUP.md 未記載) → `hedgedThresholdMs` も未記載の既存状態と揃っており、**phase16.5 (SETUP.md
  の [scraping.fallback] 節整理) に合流させる**
- **テスト設計の学び**: モジュールシングルトンの抑制キャッシュはテスト間汚染を起こす
  (`localhost` 抑制が後続テストの fan-out 期待を崩す)。`resetHedgeSuppressCache()` を
  test/index.test.ts / test/domain-strategy-cache-integration.test.ts / test/hedge-suppress.test.ts の
  afterEach に配置。また `hedgedThresholdMs: 0` は threshold が champion 決着より先に来て
  `isFinalError` の hedge skip 経路を通らなくなるため、final error のテストではデフォルト閾値を使うこと
