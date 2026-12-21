# TODO

`docs/plans/` の完了状態・優先度をトラックする。
`docs/plans/` と TODO が一致しなければ TODO を編集する。

phase 番号は **着手順**（数値が小さいほど先）。同じ大番号内（例: 2.1 と 2.2）は並列着手可能。

## 現在のフェーズ: phase24.8 完了（本番への反映待ち）

> **次サイクル候補消化状況** (`docs/knowhow/addf-dev-operation-patterns.md` 「auto-run 可能タスクが尽きたときの運用」参照):
> 1. **Plan の半自動 Step を切り分けて API 部分だけ実装** — 候補なし (phase14 Step 5 API は実装済)
> 2. **累積 Feedback の knowhow 化** — 完了 (docs/knowhow/addf-dev-operation-patterns.md 新設、2026-05-08)
> 3. **既存負債の自動修正** — 完了 (2026-05-08、`general.ts` spread refactor + `followRedirects: undefined` 明示 override)
> 4. **将来検討メモ から Plan 起票** — 完了 (2026-05-08、Playwright モードを `phase15.1-playwright-fallback.md` として昇格)
> 5. **PushNotification + CronDelete でオーナーに通知して `/loop` 停止** — option 1〜4 すべて消化済。次サイクル以降に auto-runnable がなければ実行検討

## バックログ

| 優先度 | Phase | 計画ファイル | サイズ | 状態 |
|---|---|---|:---:|---|
| — | 11.2 | [docs/plans/phase11.2-error-category.md](docs/plans/phase11.2-error-category.md) — エラーレスポンスを `category` フィールドでカテゴリ化（[riin-summaly#2](https://github.com/fruitriin/riin-summaly/issues/2)） | S | 完了 (2026-05-05) |
| — | 11.4 | [docs/plans/phase11.4-plugin-npmjs.md](docs/plans/phase11.4-plugin-npmjs.md) — npmjs.com プラグイン（Cloudflare 配下の HTML を諦め Registry API 直叩き） | S | 完了 (2026-05-05) |
| — | 11.5 | [docs/plans/phase11.5-remove-diagnostics-endpoint.md](docs/plans/phase11.5-remove-diagnostics-endpoint.md) — `/__diagnostics/parse-failures` 診断エンドポイント廃止（プライバシーリスク撤去） | S | 完了 (2026-05-05) |
| — | 11.6 | [docs/plans/phase11.6-blocked-failure-log.md](docs/plans/phase11.6-blocked-failure-log.md) — 迂回候補ログ（4xx/5xx・timeout 等を別 JSONL に記録、別 API 発見器） | S〜M | 完了 (2026-05-05) |
| — | 11.7 | [docs/plans/phase11.7-favicon-thumbnail-fallback.md](docs/plans/phase11.7-favicon-thumbnail-fallback.md) — 汎用パスで OG 画像が無い場合 favicon を thumbnail に採用（[riin-summaly#3](https://github.com/fruitriin/riin-summaly/issues/3)） | S | 完了 (2026-05-05) |
| — | 11.8 | [docs/plans/phase11.8-fastify-error-logging.md](docs/plans/phase11.8-fastify-error-logging.md) — Fastify モードのエラー観測性回復（500 を pino ログに出す） | S | 完了 (2026-05-05) |
| — | 11.1 | [docs/plans/phase11.1-deps-update.md](docs/plans/phase11.1-deps-update.md) — 依存更新（patch/minor 安全帯 + major 個別検証） | S〜M | 完了 (2026-05-05、eslint 10 のみ次回送り) |
| — | 11.3 | [docs/plans/phase11.3-scpaping-follow-redirect.md](docs/plans/phase11.3-scpaping-follow-redirect.md) — Fastify モードで scpaping のリダイレクト follow が無効化されているバグ修正（[riin-summaly#1](https://github.com/fruitriin/riin-summaly/issues/1) 真因） | S | 完了 (2026-05-05) |
| — | 11.9 | [docs/plans/phase11.9-bot-block-ua-retry.md](docs/plans/phase11.9-bot-block-ua-retry.md) — bot block 対策（複合 UA + フォールバック UA リトライ）。`SummalyBot` 文字列で WAF に弾かれるサイトを救援（実証 2/3 救える） | M | 完了 (2026-05-05、pino fallback フィールドは phase11.6 に移す) |
| — | 12.1 | [docs/plans/phase12.1-cf-workers-proxy-fallback.md](docs/plans/phase12.1-cf-workers-proxy-fallback.md) — Cloudflare Workers Free を outbound proxy として使い、Amazon class の IP block を救援。実験ステップ (Step 1.3) で GO/NO-GO 判定する設計 | M〜L | 完了 (2026-05-05 GO 確定 → 2026-05-06 followup #1〜#4 で `Rejected by type filter undefined` / 長 query / bare hostname / amzn.asia 短縮 URL すべて本番救援動作確認済み。Step 5 pino fallback フィールドのみ phase11.6 deferral と合流予定) |
| — | 12.5 | [docs/plans/phase12.5-curl-cffi-fetcher.md](docs/plans/phase12.5-curl-cffi-fetcher.md) — `curl_cffi` (libcurl-impersonate) で Chrome TLS フィンガープリントを偽装し、yodobashi 級の TLS layer bot block を救援 | M〜L | 完了 (Step 1+2+3 完了 2026-05-06、daemon 化検討のみ将来課題) |
| — | 12.6 | [docs/plans/phase12.6-sqex-store-proxy.md](docs/plans/phase12.6-sqex-store-proxy.md) — Square Enix e-STORE (`store.jp.square-enix.com`) 救援。`forceProxyFallback` フラグ新設 + sqex プラグイン追加。データセンター IP を CDN 段で広く弾く新パターン (HTTP 200 + 正規 404 ページボディ、エラーシグナル無し) を救援 | S〜M | 完了 (2026-05-07、本番デプロイ + 動作確認は運用者側) |
| 中 | 13.1 | [docs/plans/phase13.1-syosetu-embed.md](docs/plans/phase13.1-syosetu-embed.md) — 小説家になろうプラグイン + `/embed` エンドポイント基盤。プレイヤー iframe で作者・ジャンル・あらすじを表示（JS 一切なしのバニラ HTML+CSS、CSP `default-src 'none'`、XSS 全エスケープ）。なろう公式 API 直叩き、R-18 ドメインで `sensitive: true` | M〜L | ほぼ完了 (Step 1 + 2 + 3 + 4 部分 + 6 + 7 完了 2026-05-08。残 Step 5 dev 手動 — UI 検証必要のため自動化対象外) |
| 高 | 14 | [docs/plans/phase14-domain-strategy-cache.md](docs/plans/phase14-domain-strategy-cache.md) — 経路学習キャッシュ (host + path prefix 2段、JSONL 永続化、N 連続失敗で invalidate)。bootstrap JSONL 同梱で初回コスト回避。`forceCurlCffiFallback` / `forceProxyFallback` を廃止し、プラグインは「引き出し方の自在性」専用に整理。汎用パスでも自動最適化される | M〜L | ほぼ完了 (Step 1 + 2 系 + 3 + 4 + 6 + 7 + 5 部分 (`/api/strategy-cache` API) 完了 2026-05-08、残る UI パネル + 目視検証のみ — 手動範囲) |
| — | 15.6 | [docs/plans/phase15.6-nsfw-card-suppress-shared.md](docs/plans/phase15.6-nsfw-card-suppress-shared.md) — NSFW プラグイン共通: card 抑制 + embed フル表示の二層構造を `dlsite` / `iwara` / `komiflo` / `nijie` に横展開。`src/utils/nsfw-card-suppress.ts` + `nsfw-embed-html.ts` の共通 helper 化、5 プラグインで sensitive=true のときのみ抑制発火、`renderEmbed` 経由フル表示。dlsite `/comic/` / iwara `www.` 等の sensitive=false 経路は素通し維持 | M | 完了 (2026-05-11、本番デプロイは運用者側) |
| — | 15.5 | [docs/plans/phase15.5-dmm-card-suppress-embed.md](docs/plans/phase15.5-dmm-card-suppress-embed.md) — DMM プラグイン card 抑制 + embed フル表示の二層構造。phase15.3 の素朴実装で og:image / og:description が直球すぎた問題への対応。card は title 「【sitename】og:title」 / description 固定 「【R-18】 内容を伏せています」 / thumbnail null、`renderEmbed` で作品サムネ・あらすじをフル表示 (embed は明示展開原則)。XSS 防御 + CSP 多層防御 | M | 完了 (2026-05-10、本番デプロイは運用者側) |
| — | 15.3 | [docs/plans/phase15.3-plugin-dmm.md](docs/plans/phase15.3-plugin-dmm.md) — DMM (FANZA) プラグイン。`dmm.co.jp` 全サブドメインで age_check ゲートを `facebookexternalhit/1.1` UA allowlist 経由で素通し (fail mode G、nintendo-store と同型)。`skipRedirectResolution = true` で HEAD probe による gate 書き換えを回避、`sensitive: true` 固定、両 config example でコメントアウトデフォルト (NSFW 慣例) | S | 完了 (2026-05-10、本番デプロイ + 動作確認は運用者側) |
| — | 15.1 | [docs/plans/phase15.1-playwright-fallback.md](docs/plans/phase15.1-playwright-fallback.md) — Playwright モード (fail mode I 救援、SPA + JS 動的 OGP 注入対応)。phase14 経路学習キャッシュに `'playwright'` strategy を追加。`tools/playwright-fetcher/` 独立構成、allowlist 必須、メモリ要件あり (Vultr 拡張)。実ブラウザレンダリングのため最終手段位置付け | L〜XL | 取り下げ（2026-12-20、phase23.2 の Browser Run フォールバックで代替） |
| — | 15.4 | [docs/plans/phase15.4-plugin-nitori.md](docs/plans/phase15.4-plugin-nitori.md) — ニトリ (nitori-net.jp) プラグイン。公式 JSON API + curl_cffi 経路で TLS bot block 迂回を試みたが、**Followup #2 (2026-05-10)** で fail mode J 確定 (datacenter IP 全般 block、CF Workers proxy AS13335 でも 520 を観測)。プラグイン本体は維持、両 config example の `[plugins].allowed` からはコメントアウト形式で外す。家庭用 IP / library 直接利用者は引き続き使える。Followup #1 の curl_cffi CLI `--header` 機構は他の JSON API ケース用に資産として残す | M | 完了 (2026-05-10、fail mode J で本番運用は救援不可、Playwright (phase15.1) または residential proxy 待ち) |
| — | 16.1 | [docs/plans/phase16.1-docs-route-strategy.md](docs/plans/phase16.1-docs-route-strategy.md) — ドキュメント網羅性更新 (経路優先システムを目玉特徴に位置づけ)。README に「経路優先システム」セクション新設 + 4 経路 (Summaly UA / SNS Bot UA / Proxy / curl_cffi) + 経路学習キャッシュの俯瞰、プラグイン表に kakuyomu 行 + 経路列追加、test/readme-plugins.test.ts で同期漏れを構造的にガード | S〜M | 完了 (2026-05-08) |
| — | 16.2 | [docs/plans/phase16.2-deprecated-md.md](docs/plans/phase16.2-deprecated-md.md) — 廃止された機能の経緯記述を `DEPRECATED.md` に集約。旧 fastify-cli / 診断エンドポイント / parseFailureLogEndpoint / forceX プラグインフラグの 4 機能について「旧 / 新 / 廃止理由 / 移行手順」を一貫構成で記載、各 docs からは 1 行サマリ + リンクに簡素化 | S〜M | 完了 (2026-05-09) |
| — | 16.3 | [docs/plans/phase16.3-config-cleanup.md](docs/plans/phase16.3-config-cleanup.md) — config 整理 + 経路依存 fail-fast (breaking)。`[server].publicUrl` → `[embed].publicUrl` 移動 / `[embed].allowedPlugins` 削除 / `[scraping.proxy]` / `[scraping.curl_cffi]` / `[scraping.fallback]` の `categories` / `domains` TOML キー削除 (コード側固定 + bootstrap 自動導出) / `expectKnownKeys` 全セクション起動失敗化 / 経路依存 fail-fast / `useRange` default true / `parseFailureLog` ペア + デフォルト | M〜L | 完了 (2026-05-09) |
| — | 16.4 | [docs/plans/phase16.4-startup-healthcheck.md](docs/plans/phase16.4-startup-healthcheck.md) — 起動時 healthcheck (placeholder + 疎通検証)。`enabled = true` の各機能設定値が placeholder のまま (`<your>` / `/path/to/` / `...`) や uv が PATH に無い等を起動時 fail-fast。example で必須キーを placeholder で残しておけるようにする UX 改善 | S〜M | 完了 (2026-05-09) |
| — | 16.5 | docs/SETUP.md の `[scraping.proxy]` / `[scraping.curl_cffi]` / `[scraping.fallback]` セクションおよび関連ドキュメントを hedged race / phase18.1 / phase20.3–20.5 実態に合わせて全面整理 | S | 完了 |
| — | 16.6 | [docs/plans/phase16.6-proxy-health-endpoint.md](docs/plans/phase16.6-proxy-health-endpoint.md) — proxy 実 HTTP 疎通テスト。Worker 側に `/health` endpoint 追加 + summaly 起動時に HMAC なしで GET → 200 確認。phase16.4 では placeholder 検出のみで止めた、実 HTTP は別 phase | S〜M | 完了 (2026-12-20、945 件 pass。Worker の再デプロイは運用者側) |
| — | 17.1 | [docs/plans/phase17.1-addf-upstream-prune-stale-markers.md](docs/plans/phase17.1-addf-upstream-prune-stale-markers.md) — `prune-stale-markers` スキルを ADDF 本体に upstream。summaly 側で実証済 (src/+bin/ で 156→5 件、96.8% 削減)。ADDF 利用プロジェクト全般の履歴マーカー累積問題への横展開 | S〜M | 完了 (2026-12-20、ADDF 本体へは [fruitriin/ADDF#38](https://github.com/fruitriin/ADDF/issues/38) で提案。取り込みは上流の判断) |
| — | 18 | [docs/plans/phase18-hedged-fallback.md](docs/plans/phase18-hedged-fallback.md) — Hedged fallback (champion / challenger 並列発火) で経路選定を全自動化。第一候補 (champion) 失敗 or 5 秒遅延で残り全 strategy を `Promise.any` 並列発火、最速 valid 結果を採用 + 即昇格 (1 回で promotion、N 連続要件なし、降格・除外なし)。Python 側 SSRF ガード追加 (`assert_public_ip`)。`[scraping.fallback].hedgedThresholdMs` 新規 (default 5000)。**経路問題だけのサイト (monotaro クラス) は plugin / config 編集なしで自動救援される**。phase18.1 で healthcheck `uv run fetch --help` / monotaro fail mode J 整理 / Worker `ALLOWED_DOMAINS` 撤廃まで派生対応済 | M〜L | 完了 (2026-05-10、Step 1〜7 + phase18.1 派生まで完了 619 件 pass。`domains` 物理撤廃 / プラグイン棚卸し / 本番デプロイ動作確認は将来 phase or 運用者範囲) |
| — | 19.2 | [docs/plans/phase19.2-500-error-hardening.md](docs/plans/phase19.2-500-error-hardening.md) — 本番 500 エラー根絶。256h ログ分析で error 308 件中 199 件 (65%) が `getOEmbedPlayer` の `body.html` 型ガード欠落 (fixupx.com 154 件)、6 件が `parseGeneral` の無防備 `new URL` (og:image 等)。残り 103 件は外部要因 (TLS 証明書 / curl_cffi HTTP/2 切断) を `categorizeError` に `tls_error` 等で取り込み warn 降格、「error = 真のバグ」の観測規約を回復 | S〜M | 完了 (2026-07-29、Bug A/B 修正 + tls_error 新設 + 729 件 pass。本番デプロイ + 1 週間後の error 再集計は運用者側) |
| — | 19.1 | [docs/plans/phase19.1-plugin-google-drive.md](docs/plans/phase19.1-plugin-google-drive.md) — Google Drive プレビュープラグイン (iframe player)。`drive.google.com/file/d/<id>/...` を `…/preview` iframe player で返す (video / PDF / 画像 / Docs 全種別)。oEmbed 不在のため player URL を pure 構築、`skipRedirectResolution = true`、title/thumbnail は匿名メタ取得不可で null。**Google Photos は `x-frame-options: SAMEORIGIN` で iframe 不可のため本 phase スコープ外** (Playwright 導入後に card 表示で再検討) | S | 完了 (2026-06-01、Step 1〜4 + E2E 検証完了 677 件 pass。レビュー W-1/W-2/S-1/S-3 対応済。本番デプロイは運用者側) |
| — | 20.1 | [docs/plans/phase20.1-spotify-artist-description.md](docs/plans/phase20.1-spotify-artist-description.md) — Spotify アーティスト名補完。oEmbed に無いアーティスト情報を `facebookexternalhit` UA でのページ本体並行取得（`music:musician_description` → `og:description` 先頭セグメント）で補い `description` に格納。track / album パスのみ発火、短縮タイムアウト + proxy / curl_cffi / 経路学習キャッシュ記録の明示無効化で本体経路から分離。外部コントリビューション [PR #6](https://github.com/fruitriin/riin-summaly/pull/6) (@t1nyb0x) の追認 Plan | S | 完了 (2026-07-21、レビュー対応 2a178e9 + E2E 検証済 722 件 pass。本番デプロイは運用者側) |
| — | 20.2 | [docs/plans/phase20.2-plugin-shazam.md](docs/plans/phase20.2-plugin-shazam.md) — Shazam プラグイン。`/track/<id>` が SNS bot UA 以外では ID と無関係な CDN キャッシュページ (別の曲) を 200 で返す問題を、FB UA 固定で `/song/...` への 307 を追って解決。`lang` → ロケール接頭辞。Facebook bot UA を `FACEBOOK_BOT_UA` として nintendo-store / dmm と共有 | S | 完了 (2026-12-05、本番デプロイは運用者側) |
| — | 20.3 | [docs/plans/phase20.3-hedge-negative-cache.md](docs/plans/phase20.3-hedge-negative-cache.md) — hedge 負の学習 (勝者なし抑制キャッシュ) + blocked ログ cap 通知。本番 256h ログ分析で hedge fire 13,049 件の 79% (10,367 件) が全経路失敗 = 約 3〜4 万件の無駄アウトバウンド (playing-games.com 3,448 / skeb.jp 785 は全経路 429 で hedge が rate limit を自ら悪化)。勝者なし host を in-memory 短 TTL で記憶し challenger fan-out を抑制 (champion は常時発火 = 復活検知)。付帯: `JsonlAppender` cap 到達の 1 回警告 (blocked JSONL が 2026-07-07 から silent skip 中だった) | M | 完了 (2026-07-29、749 件 pass。SETUP.md 記載は phase16.5 に合流。本番デプロイ + 1 週間後の hedge 勝者なし率再集計は運用者側) |
| — | 20.4 | [docs/plans/phase20.4-strategy-cache-host-promotion.md](docs/plans/phase20.4-strategy-cache-host-promotion.md) — 経路学習キャッシュの host レベル昇格。pathKey が個別 ID を含む短縮 URL / per-item ドメイン (redd.it は 224 回 proxy 勝利を繰り返すのにキャッシュには `redd.it/1t75r8m` が 1 件だけ) で学習が構造的に効かない問題。異なる pathKey で同一 strategy が N 回勝ったら host レベルエントリに昇格 (lookup は既存の specific → general 2 段で対応済と実装時判明、記録側フックのみで実現) | M | 完了 (2026-07-29、756 件 pass。本番デプロイ + redd.it 系 hedge 減少の確認は運用者側) |
| — | 20.5 | [docs/plans/phase20.5-pinned-user-agent.md](docs/plans/phase20.5-pinned-user-agent.md) — UA の固定を `pinnedUserAgent` として fallback UA から分ける。プラグインが `userAgent` で bot UA に上書きしても、hedged race の `fallback_ua` 経路が運用者の fallback UA に差し替え、200 で返る間違ったページ (年齢ゲート / 無関係な曲) が勝ちえた。`pinnedUserAgent` はどの経路でも同じ UA を送り、`fallback_ua` 経路をゲートで外す。dmm / nintendo-store / shazam / syosetu / kakuyomu / spotify を移行し、google-drive の `/view` は Facebook bot の UA に固定 | S | 完了 (2026-12-06、763 件 pass。本番デプロイは運用者側) |
| — | 20.6 | [docs/plans/phase20.6-twitter-x-ogp.md](docs/plans/phase20.6-twitter-x-ogp.md) — twitter (X) プラグインの取得元を、403 を返すようになった `cdn.syndication.twimg.com` から X 本体の OGP (`Twitterbot/1.0` UA 固定) に切り替え | S | 完了 (2026-12-19。本番サーバからの疎通確認とデプロイは運用者側) |
| — | 21.1 | [docs/plans/phase21.1-jsonld-fallback-extraction.md](docs/plans/phase21.1-jsonld-fallback-extraction.md) — 汎用パス (`parseGeneral`) へのフル HTML JSON-LD (`application/ld+json`) フォールバック抽出。`cleanupTitle` 後に空/サイト名一致となる `<title>` 救済、`nijie.ts` 制御文字修復ヘルパ共通化 | S〜M | 完了 (2026-12-20、レビューで深さ上限と非 http(s) 画像候補の除外を追加。848 件 pass) |
| — | 21.2 | [docs/plans/phase21.2-cache-key-tracking-strip.md](docs/plans/phase21.2-cache-key-tracking-strip.md) — キャッシュキー正規化＋キャッシュ格納 `Summary.url` からのトラッキングクエリ除外（プライバシー保護）。origin 取得先 URL は変更しない | S | 完了 (2026-12-20) |
| — | 21.3 | [docs/plans/phase21.3-favicon-host-cache.md](docs/plans/phase21.3-favicon-host-cache.md) — `parseGeneral()` の favicon `HEAD` 検証を解決済み URL 単位で軽量 LRU キャッシュ（成功 1h / 失敗 10m、in-flight 共有、`setAgent()` 連動リセット＋外部 agent 時バイパス） | S | 完了 (2026-12-20、一時失敗は 60 秒に短縮。832 件 pass) |
| — | 21.4 | [docs/plans/phase21.4-oembed-provider-registry.md](docs/plans/phase21.4-oembed-provider-registry.md) — 宣言型 oEmbed プロバイダテーブル＋`createOEmbedPlugin` ファクトリ。Step 1 で汎用パスとの差分実測のうえ採用プロバイダを確定 | M | 完了 (2026-12-20、5 プロバイダ採用・TikTok 不採用。レビューで oEmbed 失敗時の general() フォールバックを追加。862 件 pass) |
| — | 21.5 | [docs/plans/phase21.5-comment-hygiene-linter.md](docs/plans/phase21.5-comment-hygiene-linter.md) — コメント誘導ローカル ESLint プラグイン (`comment-hygiene`) 新設＋`RuleTester`＋`warn` 導入・チューニング（`CLAUDE.repo.md` 種別 C/D 準拠） | S〜M | 完了 (2026-12-20、warn で導入し既存コードの警告 36 件を phase21.6 に引き継ぎ。906 件 pass) |
| — | 21.6 | [docs/plans/phase21.6-migrate-adr-comments.md](docs/plans/phase21.6-migrate-adr-comments.md) — 既存の ADR・経緯コメント（約 54 箇所）を `docs/knowhow/`・`DEPRECATED.md` へ引っ越し、`comment-hygiene/*` 4 ルールを `error` に格上げ（ロジック変更ゼロ） | M | 完了 (2026-12-20、36 件を解消し 4 ルールを error に格上げ。実行コードの変更 0 行。906 件 pass) |
| 低 | 22.1 | [docs/plans/phase22.1-head-early-abort.md](docs/plans/phase22.1-head-early-abort.md) — `general()` 経路の `<head>` パース軽量化と早期打ち切り（Step 0 で Range 非対応巨大 HTML 比率を本番計測して GO/NO-GO。phase21.1 のフル HTML JSON-LD 抽出を優先） | L（段階 A のみ S） | 見送り (2026-12-20 Step 0 計測で NO-GO。256 KiB 超 15.1% だが 1 MiB 超 1.3%、cheerio は平均 4.3 ms/件で非ボトルネック。Range が上限サイズ全体を要求しており計画の前提も誤り) |
| — | 22.2 | [docs/plans/phase22.2-curl-cffi-daemon-and-impersonate.md](docs/plans/phase22.2-curl-cffi-daemon-and-impersonate.md) — `fetch.py` の `CURLOPT_RESOLVE` IP 固定＋impersonate 更新＋HTTP/1.1 フォールバック、および `tools/curl-cffi-fetcher` 常駐デーモン化（UDS `http://unix:` / TCP、v2 HMAC＋nonce 認証） | M〜L | 完了 (2026-12-20、レビューで非 loopback の secret 必須化・スローロリス対策・環境変数プロキシ無効化・IDN の punycode 化を追加。959 件 + Python 18 件 pass) |
| — | 22.3 | [docs/plans/phase22.3-sqlite-persistent-cache.md](docs/plans/phase22.3-sqlite-persistent-cache.md) — Node 標準 `node:sqlite` によるオプトイン L2 永続キャッシュ（`[summaly.cache].sqlitePath`、デフォルト無効、遅延バッチ書き込み、`inMemory = false` 単独動作対応） | M | 完了 (2026-12-20、レビューで setup() 例外時の done 漏れ・ファイル権限 0600・スキーマ版管理を追加。933 件 pass) |
| — | 23.1 | [docs/plans/phase23.1-home-relay-egress.md](docs/plans/phase23.1-home-relay-egress.md) — 自宅回線リレー経路（`[scraping.home_relay]`、**デフォルト `enabled = false`**）。phase22.2 デーモン＋`CURLOPT_RESOLVE`＋v2 HMAC＋動的 WAN IP / IPv6 プレフィックス拒否で fail mode J を救援 | M〜L | 完了（2026-12-20、4d30d03..ddd0c92。自宅側の実機セットアップは運用者の作業） |
| — | 23.2 | [docs/plans/phase23.2-cf-browser-rendering-fallback.md](docs/plans/phase23.2-cf-browser-rendering-fallback.md) — Cloudflare Browser Rendering フォールバック（`[scraping.browser_render]`、**デフォルト `enabled = false`**）。HTTP 200 + thin 時のみ `<head>` 描画（Worker 側 Durable Object によるブラウザ時間の日次上限＋完了時 phase15.1 取り下げ） | M〜L | 完了（2026-12-20、b4e3dda..8a4daea。Followup #1〜#3 で取得エラー時の描画・ネガティブキャッシュの SQLite 保存・取得エラー側の予算制御を追加（..a5fe500）。本番への反映は運用者の作業） |
| — | 24.1 | [docs/plans/phase24.1-hedge-suppress-final-error.md](docs/plans/phase24.1-hedge-suppress-final-error.md) — hedge 抑制で 404・410・`unsupported_type` などの URL 単位の確定的な失敗をホストの抑制に数えない（形式検証で発見） | S | 完了 (2026-12-20、Antigravity とペア。レビューで迂回経路の空 content-type の分類も修正。1035 件 pass) |
| — | 24.2 | [docs/plans/phase24.2-domain-strategy-compaction-tombstone.md](docs/plans/phase24.2-domain-strategy-compaction-tombstone.md) — 経路学習キャッシュの compaction で破棄済みマークを消さない（再起動で bootstrap が復活する。形式検証で発見） | S〜M | 完了 (2026-12-20、Antigravity とペア。上限は 30 日・1000 件。1045 件 pass) |
| — | 24.3 | [docs/plans/phase24.3-browser-render-negative-separate-ttl.md](docs/plans/phase24.3-browser-render-negative-separate-ttl.md) — Browser Run のネガティブキャッシュで一時的な期限と段階的 TTL の期限を分ける（「救えなかった」記録が捨てられる。形式検証で発見） | M | 完了 (2026-12-20、Antigravity とペア。SQLite のテーブルは変更なし。1052 件 pass) |
| — | 24.4 | [docs/plans/phase24.4-browser-worker-ip-guard-parity.md](docs/plans/phase24.4-browser-worker-ip-guard-parity.md) — Browser Run Worker の予約 IP 判定を summaly 側とそろえる（形式検証で発見。Worker の再デプロイは運用者の作業） | S | 完了 (2026-12-20、Antigravity とペア。SpecialRanges から突き合わせテストを自動生成。1057 件 pass。Worker の再デプロイは運用者の作業) |
| — | 24.5 | [docs/plans/phase24.5-browser-worker-url-in-body.md](docs/plans/phase24.5-browser-worker-url-in-body.md) — Browser Run Worker に対象 URL を POST のボディで渡す（本番検証で Workers Logs に対象 URL が残ることが分かった。Worker と summaly を続けてデプロイ） | S | 完了 (2026-12-20、Antigravity とペア。拒否理由のログが URL を記録させる穴もレビューで修正。1060 件 pass。本番への反映は運用者の作業) |
| — | 24.6 | [docs/plans/phase24.6-browser-render-same-host-serialize.md](docs/plans/phase24.6-browser-render-same-host-serialize.md) — Browser Run で同じホストへの描画を、前の判定が終わるまで待たせる（本番検証で同じホストを 1 秒違いで 2 回描画していた） | S | 完了 (2026-12-20、Antigravity とペア) |
| — | 24.7 | [docs/plans/phase24.7-browser-render-outcome-log.md](docs/plans/phase24.7-browser-render-outcome-log.md) — Browser Run の結果と見送りの理由を、本番の info ログに出す（見送りの理由が debuglog にしか出ず、本番で数えられなかった） | S | 完了 (2026-12-21、Antigravity とペア) |
| — | 24.8 | [docs/plans/phase24.8-browser-render-plugin-fetch-error.md](docs/plans/phase24.8-browser-render-plugin-fetch-error.md) — WAF に弾かれる URL で Browser Run を試し（プラグインが `browserRenderOnFetchError` を宣言）、安定して救えるホストは直行する | L | 完了 (2026-12-21、実装 Claude・レビュー Antigravity。nitori・yodobashi が宣言、twitter は対象外。1081 件 pass。本番への反映は運用者の作業) |
| 高 | 25.1 | [docs/plans/phase25.1-observability-log-analyzer.md](docs/plans/phase25.1-observability-log-analyzer.md) — 観測ログ集計 CLI（`bin/analyze-logs.ts` / `pnpm analyze-logs`）。Browser Run・hedged race・error・`parse-failures*.jsonl` を横断集計して Markdown / JSON レポートを出力 | S〜M | 未着手 |
| 高 | 25.2 | [docs/plans/phase25.2-proxy-worker-hardening-and-privacy.md](docs/plans/phase25.2-proxy-worker-hardening-and-privacy.md) — `cf-proxy-worker` の `POST /fetch` JSON ボディ署名移行・クエリ非ログ 403・予約 IP 域パリティ（`ipaddr.js` 突合）・`pnpm typecheck` 統合・単体テスト追加（反映時は Worker 先行） | M | 未着手 |
| 中 | 25.3 | [docs/plans/phase25.3-browser-render-efficiency-and-spa-wait.md](docs/plans/phase25.3-browser-render-efficiency-and-spa-wait.md) — Browser Run の救済率と無料枠コストの両立。Step 0 本番ログ実測を GO/NO-GO ゲートに、条件付き短待機と軽量 SPA シェル判定（shadow mode 先行）を検討 | M（Step 0 のみ S） | 未着手 |
| 中 | 25.4 | [docs/plans/phase25.4-core-module-and-dedup-refactor.md](docs/plans/phase25.4-core-module-and-dedup-refactor.md) — `src/utils/browser-render-fallback.ts`・`src/index.ts` の責務分割と 3 層重複排除＋ホスト排他の図解（外部挙動・公開 API 不変） | M | 未着手 |

### 将来検討メモ (Plan は未起票)

> **2026-05-08**: Playwright モード (fail mode I 対策) は [docs/plans/phase15.1-playwright-fallback.md](docs/plans/phase15.1-playwright-fallback.md) に Plan 昇格しました。phase14 経路学習キャッシュに統合する設計方針 (旧 `forcePlaywrightFallback` フラグ案は廃止、`'playwright'` strategy を bootstrap JSONL に追加する形に変更)。着手トリガーは引き続き「fail mode I の発生頻度が無視できないレベル」または「個人的に preview したい SPA EC が増えた時」。

- **将来候補 (Plan 未起票): `getJson` の経路学習キャッシュ統合**: phase15.4 (nitori) で「JSON API も TLS layer block 配下にあり curl_cffi 経由が必要」というパターンが発見された。現状 `getJson` は `getResponse` 直接呼びで経路学習キャッシュ非統合のため、ニトリプラグインは `viaCurlCffi` 直接呼びの個別 hardcode 方式を取った。同種ケース (TLS 配下 JSON API) が再発したり、`getJson` 利用箇所 (spotify / komiflo / twitter / npmjs / youtube / syosetu) で経路学習キャッシュの便益が見えたら、`getJson` 内部を `fetchResponse` 経路 (typeFilter を JSON 用に上書き) に書き換えることで全プラグイン透過的に経路学習キャッシュ恩恵を受けられる。**着手トリガー**: 同種ケース再発 / `getJson` 利用箇所での経路問題発覚 (e.g. komiflo の `api.komiflo.com` 経由が将来 bot block されるケース等)。サイズ M (`getJson` 改修 + 6 プラグインの副作用評価)

### 外部リポ連携（summaly スコープ外）

| 項目 | 概要 | 状態 |
|---|---|---|
| Misskey fork: UrlPreview の `lang` を localStorage 生値ベースに変更 | `frontend-shared/js/config.ts` の `?? 'en-US'` ハードコードで未設定ユーザーが `lang=en-US` を summaly に送り続ける問題の根本対策 | 計画のみ（Misskey fork 側で実施） |
| Misskey fork: summaly の `error.category` を受け取って分岐表示 | phase11.2 が完了したら受け側を実装。「プレビューできませんでした」を timeout / bot block / 404 等に細分化 | 計画のみ（phase11.2 完了後に着手） |
| Misskey fork: Amazon プレビュー失敗の切り分け（[riin-summaly#1](https://github.com/fruitriin/riin-summaly/issues/1)） | summaly 単体では取れる URL (`amzn.asia/d/07Bh8rNE`) が Misskey 上で失敗する原因を Misskey クライアント・サーバのどこで弾いているか特定 | 調査タスク（Misskey fork 側） |

> 上記 3 件すべての詳細は [docs/plans/external-misskey-fork-urlpreview-lang.md](docs/plans/external-misskey-fork-urlpreview-lang.md) に集約。

### 並列実行マップ

```
phase1.1  完了
phase1.2  完了
phase2.1  完了
phase2.2  完了
   ↓
phase3.1  完了
phase3.2  完了
phase4.1  完了
phase4.2  完了
phase5.1  完了
phase7.1  完了
phase8.1  完了
phase6.1  完了
phase9.1  完了
phase10.1 完了
   ↓
phase11.1 完了（依存更新、eslint 10 のみ次回送り）
phase11.2 完了（エラーカテゴリ化）
phase11.4 完了（npmjs プラグイン）
phase11.5 完了（診断エンドポイント廃止）
phase11.6 完了（迂回候補ログ）
phase11.7 完了（favicon サムネ）
phase11.8 完了（エラーログ出力）
phase11.9 完了（bot block UA リトライ、pino fallback フィールドは phase11.6 に移す）
   ↓
phase12.1 完了（CF Workers proxy fallback、Step 1〜7 + dev 統合 + E2E 検証済、pino fallback のみ phase11.6 と合流予定）
phase12.2 完了（youtube /live/ URL 対応）
phase12.3 完了（nintendo-store プラグイン、facebookexternalhit UA 固定）
phase12.4 完了（yodobashi プラグイン、proxy categories 拡張パターン）
phase12.5 完了（curl_cffi TLS impersonation、Step 1+2+3 完了 2026-05-06、daemon 化検討のみ将来課題）
phase12.6 完了（sqex プラグイン + forceProxyFallback 新設、エラーシグナルなし IP block 新パターン救援）
   ↓
phase13.1 ほぼ完了（Step 1+2+3+4 部分+6+7 完了 2026-05-08、Step 5 dev 手動のみ残）
phase14   ほぼ完了（Step 1+2+3+4+6+7+5 部分 (`/api/strategy-cache`) 完了 2026-05-08、残る Step 5 UI パネル + 目視検証のみ — 手動範囲）
   ↓
phase15.1 取り下げ（phase23.2 で代替）
   ↓
phase18   完了（Hedged fallback、champion / challenger 並列発火で経路選定全自動化、BREAKING、phase18.1 派生対応含む）
   ↓
phase19.1 完了（google-drive プラグイン + /embed CSS cqi scale ラップ）
phase19.2 完了（500 エラー根絶 + tls_error 新設）
   ↓
phase20.1 完了（Spotify アーティスト名補完）
phase20.2 完了（Shazam プラグイン）
phase20.3 完了（hedge 負の学習 + JsonlAppender cap 警告）
phase20.4 完了（経路学習キャッシュ host レベル昇格）
phase20.5 完了（pinnedUserAgent 分離）
phase20.6 完了（twitter プラグインを X 本体の OGP 取得へ移行）
phase16.5 完了（docs/SETUP.md 全面整理）
phase16.6 完了（proxy Worker の /health と起動時疎通確認）
   ↓
[推奨着手順]
phase21.2 完了（キャッシュキー正規化＋Summary.url 保護）  ┐─ 並列着手可
phase21.3 完了（favicon HEAD キャッシュ＋setAgent 連動）  ┘
   ↓
phase21.1 完了（フル HTML JSON-LD 汎用フォールバック抽出）
   ↓
phase21.4 完了（宣言型 oEmbed プロバイダテーブル）
   ↓
phase22.3 完了（node:sqlite 永続キャッシュ）
   ↓
phase22.2 完了（curl_cffi デーモン＋CURLOPT_RESOLVE＋v2 HMAC）
   ↓
phase23.1 完了（自宅回線リレー経路、既定 off。WAN / IPv6 / NAT64 の保護と Stage 2 の発火条件をレビューで強化）

[独立トラック]
phase21.5 完了（コメント誘導 ESLint プラグイン warn 導入） → phase21.6 完了（既存コメント引っ越し＋error 格上げ）
phase22.1 見送り（<head> パース軽量化/打ち切り — Step 0 本番計測で NO-GO）
phase23.2 完了（CF Browser Run フォールバック、既定 off。取得エラー時は許可リスト・2 回目から・1 日 180 秒の上限つき）
   ↓
phase24.1〜24.4 完了（形式検証で見つかったバグの修正。Antigravity とペアで実装）
phase24.5 完了（Browser Run Worker に対象 URL を POST のボディで渡す。本番検証で発見）
phase24.6 完了（Browser Run の同一ホスト排他と同一 URL 共有復活。本番検証で発見）
phase24.7 完了（Browser Run の判定結果と見送り理由を info ログに出力。本番検証で発見）
phase24.8 完了（プラグインの取得エラー時の Browser Run と、安定して救えるホストの直行）
   ↓
phase25.1 未着手（観測ログ集計 CLI）             ┐─ 並列着手可
phase25.2 未着手（cf-proxy-worker 強化・URL 非残存）┘
   ↓
phase25.4 未着手（コアモジュール分割・3 層重複排除整理 — 単独ブランチ）
   ↓
phase25.3 未着手（Browser Run 効率・短待機 — Step 0 実測ゲート付き）
```

---

## アーカイブ

| Phase | 計画ファイル | 状態 |
|---|---|---|
| 1.1 | [docs/plans/phase1.1-fastify-cache-control.md](docs/plans/phase1.1-fastify-cache-control.md) — Fastify Cache-Control 即修正 ([issue #27](https://github.com/misskey-dev/summaly/issues/27)) | 完了 (2026-05-03)、Progress: [.claude/Progresses/2026-05-03-phase1.1-fastify-cache-control.md](.claude/Progresses/2026-05-03-phase1.1-fastify-cache-control.md) |
| 1.2 | [docs/plans/phase1.2-options-mutation-fix.md](docs/plans/phase1.2-options-mutation-fix.md) — `summaly()` の opts mutation バグ修正 | 完了 (2026-05-03)、Progress: [.claude/Progresses/2026-05-03-phase1.2-options-mutation-fix.md](.claude/Progresses/2026-05-03-phase1.2-options-mutation-fix.md) |
| 2.1 | [docs/plans/phase2.1-plugin-infrastructure.md](docs/plans/phase2.1-plugin-infrastructure.md) — プラグイン基盤（getJson / name / UA / 短縮URL） | 完了 (2026-05-03)、Progress: [.claude/Progresses/2026-05-03-phase2.1-plugin-infrastructure.md](.claude/Progresses/2026-05-03-phase2.1-plugin-infrastructure.md) |
| 2.2 | [docs/plans/phase2.2-mei23-non-plugin.md](docs/plans/phase2.2-mei23-non-plugin.md) — mei23 非プラグイン軽量変更（PDF除く / [issue #39](https://github.com/misskey-dev/summaly/issues/39) 含む） | 完了 (2026-05-03)、Progress: [.claude/Progresses/2026-05-03-phase2.2-mei23-non-plugin.md](.claude/Progresses/2026-05-03-phase2.2-mei23-non-plugin.md) |
| 3.1 | [docs/plans/phase3.1-plugin-oembed.md](docs/plans/phase3.1-plugin-oembed.md) — oEmbed 系プラグイン（youtube / spotify） | 完了 (2026-05-03)、Progress: [.claude/Progresses/2026-05-03-phase3.1-plugin-oembed.md](.claude/Progresses/2026-05-03-phase3.1-plugin-oembed.md) |
| 3.2 | [docs/plans/phase3.2-plugin-dom.md](docs/plans/phase3.2-plugin-dom.md) — DOM 後処理系プラグイン（dlsite / iwara / komiflo / nijie） | 完了 (2026-05-04)、Progress: [.claude/Progresses/2026-05-04-phase3.2-plugin-dom.md](.claude/Progresses/2026-05-04-phase3.2-plugin-dom.md) |
| 4.1 | [docs/plans/phase4.1-fastify-in-memory-cache.md](docs/plans/phase4.1-fastify-in-memory-cache.md) — Fastify インメモリ LRU キャッシュ | 完了 (2026-05-04)、Progress: [.claude/Progresses/2026-05-04-phase4.1-fastify-in-memory-cache.md](.claude/Progresses/2026-05-04-phase4.1-fastify-in-memory-cache.md) |
| 4.2 | [docs/plans/phase4.2-inflight-dedup.md](docs/plans/phase4.2-inflight-dedup.md) — Fastify in-flight dedup（thundering herd 緩和） | 完了 (2026-05-04)、Progress: [.claude/Progresses/2026-05-04-phase4.2-inflight-dedup.md](.claude/Progresses/2026-05-04-phase4.2-inflight-dedup.md) |
| 5.1 | [docs/plans/phase5.1-pdf-support.md](docs/plans/phase5.1-pdf-support.md) — PDF 対応（オプトイン+ハング対策5層） | 完了 (2026-05-04)、Progress: [.claude/Progresses/2026-05-04-phase5.1-pdf-support.md](.claude/Progresses/2026-05-04-phase5.1-pdf-support.md) |
| 7.1 | [docs/plans/phase7.1-dev-server.md](docs/plans/phase7.1-dev-server.md) — Dev サーバ（動作確認 UI） | 完了 (2026-05-05)、Progress: [.claude/Progresses/2026-05-05-phase7.1-dev-server.md](.claude/Progresses/2026-05-05-phase7.1-dev-server.md) |
| 8.1 | [docs/plans/phase8.1-toml-config.md](docs/plans/phase8.1-toml-config.md) — TOML ベースの設定ファイルへの移行 | 完了 (2026-05-05)、Progress: [.claude/Progresses/2026-05-05-phase8.1-toml-config.md](.claude/Progresses/2026-05-05-phase8.1-toml-config.md) |
| 6.1 | [docs/plans/phase6.1-plugin-twitter.md](docs/plans/phase6.1-plugin-twitter.md) — twitter (X) プラグイン取り込み（mei23 fork ベース + player iframe 追加） | 完了 (2026-05-05) |
| 9.1 | [docs/plans/phase9.1-short-url-get-fallback.md](docs/plans/phase9.1-short-url-get-fallback.md) — 短縮 URL の HEAD 失敗時 GET フォールバック | 完了 (2026-05-05) |
| 10.1 | [docs/plans/phase10.1-parse-failure-log.md](docs/plans/phase10.1-parse-failure-log.md) — パース失敗ドメインのログ蓄積（プラグイン候補発見器） | 完了 (2026-05-05) |
