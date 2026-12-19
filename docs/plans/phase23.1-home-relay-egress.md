# phase23.1 — 自宅回線リレー経路（`home_relay` / fail mode J 対策、デフォルト無効）

## 背景

[docs/knowhow/spa-dynamic-ogp-unfixable.md](../knowhow/spa-dynamic-ogp-unfixable.md) で確定した **fail mode J（datacenter IP 全般 block）** では、ニトリ（`nitori-net.jp`）やモノタロウ（`monotaro.com`）のように:
- 本番 Vultr Tokyo IP + `curl_cffi`（Chrome TLS 偽装）→ HTTP/2 `INTERNAL_ERROR` で切断
- Cloudflare Workers proxy (AS13335) → 403 / 520 で拒否
- **自宅回線（家庭用 ISP IP）+ `curl_cffi` → 200 + 完璧な OGP / JSON**

という挙動を示すサイトが存在する。商用 residential proxy は月額コスト・信頼性・規約リスクの面で個人運用に向かないが、**運用者自身の自宅常時起動マシン（Mac / Raspberry Pi / NAS 等）上で phase22.2 の `curl_cffi` デーモンを動かし、Tailscale または Cloudflare Tunnel 経由で Vultr の summaly から叩く** 構成であれば、追加費用ゼロかつ安全に自分専用の residential egress を構築できる。

## ゴール

- **デフォルト無効（`[scraping.home_relay].enabled = false`）** のオプトイン取得経路 `home_relay` を hedged race へ追加する
- phase22.2 の `tools/curl-cffi-fetcher` デーモン（`fetch-daemon`）をそのまま自宅側リレーサーバとして利用し、新規サーバ実装の重複を避ける
- 通常トラフィックは既存 4 経路でさばき、既存経路で失敗/遅延した fail mode J 系ドメインだけ `home_relay` が救援・学習されるようにする

## 非ゴール

- 自宅回線リレーをデフォルト有効にすること（個人環境依存のため必ずオプトイン）
- 自宅側ネットワークの公開ポート開放（Tailscale / Cloudflare Tunnel の閉域接続を前提とする）
- 第三者へのオープンプロキシ提供（HMAC-SHA256 + タイムスタンプ窓 + `assert_public_ip` SSRF ガードを必須化）

## 設計詳細

### 1. セキュリティ設計（自宅 LAN・グローバル IPv6・WAN ヘアピン保護が最優先）
自宅マシンからリクエストを飛ばす以上、プライベート IPv4 だけでなく **自宅機器のグローバル IPv6 アドレスや自宅 WAN IP へのヘアピン（ルータ管理画面等）、さらに DNS rebinding** を確実に塞ぐ必要がある:
1. **`CURLOPT_RESOLVE` による検証済み IP 固定（必須前提条件）**: phase22.2 で `fetch.py` に入れる `CurlOpt.RESOLVE` 固定を前提とし、検査時と接続時の名前解決ズレ（DNS rebinding）を構造的に遮断する
2. **strict public IP + 動的ホームネットワーク拒否リスト**:
   - 自宅側 `fetch-daemon` は `assert_public_ip()`（`ip.is_global` 判定）を **常に強制**（自宅リレーモードでは `SUMMALY_ALLOW_PRIVATE_IP` を無視する `--strict-public-ip` フラグ）
   - 静的 `DENY_CIDRS` 設定に加え、**自宅の WAN IP とローカル NIC のグローバル IPv6 プレフィックス（`/64` 等）は動的に変化し得る** ため、起動時 1 回限りではなく **定期再検出（例: 5 分ごと）＋ローカル NIC IPv6 プレフィックスのリクエストごとの最新照合** で拒否リストへ自動反映し、ヘアピン接続と自宅 IPv6 機器への到達を遮断する
3. **v2 HMAC-SHA256 認証＋nonce リプレイ防止（必須）**: phase22.2 のデーモン専用 v2 署名（`${method}\n${path}\n${ts}\n${nonce}\n${sha256(body)}` + ±5 分窓 + 使用済み nonce 拒否）を必須化（`SUMMALY_HOME_RELAY_SECRET` 未設定なら起動拒否）
4. `https:` スキーム限定（全リダイレクトホップ再検証）
5. レート制限 / 同時実行上限（例: 同時 4 本、毎分 60 リクエスト上限）を自宅デーモン側に持ち、万一バーストしても自宅回線を圧迫しない

### 2. hedged race・経路学習キャッシュへの統合
- `DomainStrategy` に `'home_relay'` を追加（`ALL_STRATEGIES = ['default', 'fallback_ua', 'proxy', 'curl_cffi', 'home_relay']`）
- **自宅回線保護のための段階発火**:
  - 既存の `fallback_ua` / `proxy` / `curl_cffi` と同時に毎回発火すると自宅回線の帯域を無駄食いするため、オプションで **`onlyOnFallback`（デフォルト `true`）** — すなわち「学習済み champion が `home_relay` のとき、または他経路が全滅・2 段目タイムアウトしたときだけ発火」するモードを検討する（Step 1 で単純並列 vs 2 段発火のトレードオフを確定）
- `DomainStrategyCache` へ `'home_relay'` を学習・永続化できる（`nitori` 等は bootstrap には入れず、運用環境で自動学習またはカスタム `bootstrapPath` で指定）

### 3. 設定スキーマ (`config.example.toml` / `bin/config-loader.ts` / `bin/healthcheck.ts`)
```toml
[scraping.home_relay]
# 自宅回線上の curl_cffi デーモンを経由する residential egress 経路 (fail mode J 対策、オプトイン)。
# Tailscale / Cloudflare Tunnel 経由の接続を前提とする。未利用なら enabled = false のまま。
enabled = false
url = "https://home-relay.<your-domain>.com"
# secret は環境変数 SUMMALY_HOME_RELAY_SECRET 経由が推奨
timeoutMs = 30000
impersonate = "chrome"
```
- `enabled = false` がデフォルトのため、未設定環境では起動チェック・ランタイムともにゼロ影響
- `enabled = true` 時は `healthcheck.ts` で placeholder 検出 (`<your>`) と secret 必須検証を行う

### 4. `nitori` プラグインとの連携
- `src/plugins/nitori.ts` は現在 `viaCurlCffi` を直接呼んでいるが、`home_relay` が有効な環境では `home_relay` 経由（または `viaCurlCffi` の経路選択）で OCC API を叩けるように拡張し、本番 VPS からニトリ商品ページが再び取得可能になる導線を作る

## 実装ステップ

### Step 1: 自宅リレー向け安全オプションを `daemon.py` に追加 (S〜M)
- [x] `daemon.py` に `--strict-public-ip`（`SUMMALY_ALLOW_PRIVATE_IP` 無視）、`--deny-cidrs`（静的拒否リスト）、ローカル NIC IPv6 プレフィックス＋WAN IP の定期再検出（＋リクエスト時最新照合）、v2 HMAC 必須モード、簡易レートリミッタを追加
- [x] Python 単体テスト追加（自宅グローバル IPv6 プレフィックス・WAN IP ヘアピン・動的 IP 変更後の拒否を確認）

### Step 2: `src/utils/home-relay.ts` と hedged race / 経路学習キャッシュ統合 (M)
- [x] `viaHomeRelay()` クライアント実装（phase22.2 の v2 HMAC + nonce 署名共有、`AbortSignal` 対応、`maxSize` 中断、`PREDECODED_UTF8` 付与）
- [x] `DomainStrategy` / `hedged-fetch.ts` / `got.ts` に `home_relay` 経路を統合（デフォルト無効時は完全スキップ）

### Step 3: 設定・healthcheck・`nitori` 連携 (S〜M)
- [x] `bin/config-loader.ts` / `bin/healthcheck.ts` に `[scraping.home_relay]` セクション追加（デフォルト `enabled = false`）
- [x] `config.example.toml` / `docs/deploy-examples/summaly-config.example.toml` 同期
- [x] `src/plugins/nitori.ts` で `homeRelay` 設定時にそちらを経由できるルートを追加

### Step 4: テスト・ドキュメント・品質ゲート (S〜M)
- [x] `test/home-relay.test.ts` 追加（v2 HMAC 署名・nonce・`AbortSignal`・`maxSize`・`ssrf_blocked`・`enabled=false` 無影響）
- [x] `test/config-loader.test.ts` / `test/healthcheck.test.ts` / `test/domain-strategy-cache.test.ts` 拡張
- [x] `docs/SETUP.md` に Tailscale / Cloudflare Tunnel を使った自宅側セットアップ手順と WAN IP / IPv6 保護設定を追記
- [x] 全検証通過

## 前提・依存

- **phase22.2（`curl_cffi` 常駐デーモン化＋`fetch.py` の `CURLOPT_RESOLVE` 検証済み IP 固定＋v2 HMAC 認証）の完了が必須前提**（DNS rebinding 防御とサーバ実装を共有するため）

## サイズ見積もり

M〜L（phase22.2 完了後なら 1 セッションで完結可能）

## 実装完了状況

2026-12-20 に完了し、取り込んだ（4d30d03..ddd0c92）。実装は Antigravity が担当し、Claude が 2 回レビューした（r1 は REQUEST_CHANGES、r2 で承認）。

- 自宅側デーモンの `--home-relay` モードは、次の 3 つを強制する。弱める指定（`--ipv6-prefix-len` を 64 より長くする、レート制限 0、同時実行数 17 以上）は起動時に拒否する
  - secret 必須
  - strict-public-ip（`SUMMALY_ALLOW_PRIVATE_IP` を無視する）
  - ローカル NIC のグローバル IP の拒否
- WAN IPv4 へのヘアピンを防ぐため、`--deny-cidrs` か `--wan-ip-url` のどちらかがないと起動しない（`--allow-no-wan-protection` を明示したときだけ、警告付きで起動する）
- ローカル NIC の再検出は、ロックの外で非同期に行う。失敗したときや、件数が 0 件に落ちたときは、前回の拒否リストを保持する
- IPv4-mapped と NAT64（`64:ff9b::/96`）は、埋め込まれた IPv4 を取り出してから判定する
- hedged race の Stage 2 は、Stage 1 が全滅し、確定的な失敗（404・410・SSRF など）がなく、操作全体の締切が残っているときだけ発火する。`onlyOnFallback = true` のときは、home_relay の勝利を経路学習キャッシュに記録しない
- 検証: Node 976 passed・1 skipped、Python 28 OK、型チェック・eslint・ビルドはエラーなし
- 残り: 自宅マシンと Tailscale / Cloudflare Tunnel の実機セットアップ、実回線での疎通確認（運用者の作業）
