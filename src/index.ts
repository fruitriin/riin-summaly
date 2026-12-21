/**
 * summaly
 * https://github.com/misskey-dev/summaly
 */

import got, { type Agents as GotAgents } from 'got';
import * as cheerio from 'cheerio';
import { LRUCache } from 'lru-cache';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { SummalyResult as _SummalyResult } from '@/summary.js';
import { SummalyPlugin as _SummalyPlugin } from '@/iplugin.js';
import { general, parseGeneral, type GeneralScrapingOptions } from '@/general.js';
import {
	DEFAULT_BROWSER_RENDER_MAX_QUEUE_WAIT_MS,
	fetchBrowserRenderHead,
	markBrowserRenderHostUnrescuable,
	type BrowserRenderHeadSummary,
	type BrowserRenderUnrescuableReason,
	clearBrowserRenderNegativeStore,
	isBrowserRenderFetchErrorEnabled,
	isBrowserRenderHostNegative,
	logBrowserRenderFailure,
	recordBrowserRenderFetchError,
	recordBrowserRenderNormalSuccess,
	recordBrowserRenderRescue,
	shouldRenderDirect,
	setBrowserRenderNegativeStore,
	withBrowserRenderHostLock,
	type BrowserRenderConfig,
	type BrowserRenderDirectMode,
	type BrowserRenderFailureLog,
	type BrowserRenderOutcomeRecord,
	type BrowserRenderTrigger,
} from '@/utils/browser-render-fallback.js';
import { DEFAULT_BOT_UA, DEFAULT_OPERATION_TIMEOUT, DEFAULT_RESPONSE_TIMEOUT, assertPublicIpResponse, getEffectiveAgent, isFinalError, setAgent } from '@/utils/got.js';
import { HedgedRaceAllFailedError } from '@/utils/hedged-fetch.js';
import { plugins as builtinPlugins } from '@/plugins/index.js';
import { KNOWN_SHORT_HOSTS } from '@/utils/short-urls.js';
import { sanitizeUrl } from '@/utils/sanitize-url.js';
import { buildCspDirectiveParts } from '@/utils/csp-origin.js';
import { StatusError } from '@/utils/status-error.js';
import {
	ParseFailureLog,
	isThinSummary,
	categorizeError,
	sanitizeUrlForLog,
	type SummalyErrorCategory,
} from '@/utils/parse-failure-log.js';
import { chooseLogLevel } from '@/utils/log-level.js';
import {
	DomainStrategyCache,
	getActiveCache,
	getDefaultBootstrapPath,
	setActiveCache,
	type CacheRecordingState,
} from '@/utils/domain-strategy-cache.js';
import { buildCacheKey, stripTrackingParams } from '@/utils/cache-key.js';
import { DEFAULT_SQLITE_CACHE_MAX_ENTRIES, SqliteSummaryCache } from '@/utils/sqlite-cache.js';
import { BrowserRenderNegativeStore } from '@/utils/browser-render-negative-store.js';

// 公開型として再 export（消費者が SerializableError['category'] でなく直接の名前で参照できるよう）
export type { SummalyErrorCategory };

export type SummalyResult = _SummalyResult;

export type SummalyPlugin = _SummalyPlugin;

export type SummalyOptions = {
	/**
	 * Accept-Language for the request
	 */
	lang?: string | null;

	/**
	 * `summaly()` の **初期 HEAD/GET でリダイレクトを解決するかどうか**。デフォルト true。
	 *
	 * - `true`: 最初に `resolveRedirect()` を呼んで最終 URL を確定してからプラグインマッチング
	 * - `false`: 受け取った URL のままプラグインマッチング（ただし `KNOWN_SHORT_HOSTS` は例外で常に解決される）
	 *
	 * Note: このフラグは **summaly レイヤの初期 URL 解決限定**。scrape 本体（`scpaping()` 内の
	 * got リクエスト）は常にリダイレクトを follow する（SSRF 対策は `maxRedirects: 5` + プライベート
	 * IP ガードで担保）。
	 */
	followRedirects?: boolean;

	/**
	 * Custom Plugins
	 */
	plugins?: SummalyPlugin[];

	/**
	 * Custom HTTP agent
	 */
	agent?: GotAgents;

	/**
	 * User-Agent for the request
	 */
	userAgent?: string;

	/**
	 * Response timeout.
	 * Set timeouts for each phase, such as host name resolution and socket communication.
	 */
	responseTimeout?: number;

	/**
	 * Operation timeout.
	 * Set the timeout from the start to the end of the request.
	 */
	operationTimeout?: number;

	/**
	 * Maximum content length.
	 * If set to true, an error will occur if the content-length value returned from the other server is larger than this parameter (or if the received body size exceeds this parameter).
	 */
	contentLengthLimit?: number;

	/**
	 * Content length required.
	 * If set to true, it will be an error if the other server does not return content-length.
	 */
	contentLengthRequired?: boolean;

	/**
	 * Cache-Control max-age (seconds) for successful responses in Fastify mode.
	 * Defaults to 604800 (1 week). Set to 0 to emit `Cache-Control: no-store`.
	 * Must be a non-negative finite number; negative values throw at register time.
	 */
	cacheMaxAge?: number;

	/**
	 * Cache-Control max-age (seconds) for error responses in Fastify mode.
	 * Defaults to 3600 (1 hour). Set to 0 to emit `Cache-Control: no-store`.
	 * Must be a non-negative finite number; negative values throw at register time.
	 */
	cacheErrorMaxAge?: number;

	/**
	 * Range リクエストで先頭領域のみ取得する。サーバが Range 未対応なら通常 GET と同等。
	 * 帯域節約用途。
	 */
	useRange?: boolean;

	/**
	 * 利用許可するプラグインの name 一覧。
	 * - undefined → 全プラグイン有効（互換挙動）
	 * - string[] → 配列に含まれる name のプラグインのみ有効（オプトイン）
	 * - [] → 組み込み全 disable（汎用パスのみで動く運用）
	 * 配列のフィルタ対象は組み込みプラグインのみ。`plugins` で渡したカスタムプラグインは除外されない。
	 */
	allowedPlugins?: string[];

	/**
	 * Fastify モードで summaly サーバ自身が LRU ベースのインメモリキャッシュを持つかどうか。デフォルト false。
	 * true にすると、cacheMaxAge 内の同一 URL リクエストは origin に到達せず、サーバ内のキャッシュから返す。
	 * プロセス再起動でキャッシュは消える（永続キャッシュは別実装）。
	 */
	inMemoryCache?: boolean;

	/**
	 * インメモリキャッシュの最大エントリ数。デフォルト 1000。
	 * 1 エントリ数 KB として 1000 で数 MB 程度のメモリ消費を見込む。
	 */
	inMemoryCacheMaxEntries?: number;

	/**
	 * Fastify モード**専用**の SQLite (`node:sqlite`) 永続 L2 キャッシュファイルパス。デフォルト未設定（無効）。
	 * 未設定時は `node:sqlite` をロードせず、ファイルも作成しない。
	 * `inMemoryCache: false` 単独でも動作するが、同期読み出しを避けるため `inMemoryCache: true` 併用を推奨する。
	 */
	sqliteCachePath?: string;

	/**
	 * SQLite 永続 L2 キャッシュの最大エントリ数。デフォルト 50000（正整数）。
	 */
	sqliteCacheMaxEntries?: number;

	/**
	 * Fastify プラグインモード**専用**の in-flight リクエスト dedup を有効化する。デフォルト true。
	 * 同一 URL に並列でリクエストが来た場合、先頭リクエストの結果を後続も共有することで
	 * origin への同時アクセスを 1 本化する（thundering herd 緩和）。
	 * `inMemoryCache` とは独立に効くため、キャッシュ無効でも並列の集中だけは抑えられる。
	 * 完全に従来挙動に戻すには `false` を明示する。
	 *
	 * Note: ライブラリの `summaly()` 関数を直接呼び出す利用法では参照されない（無視される）。
	 */
	inFlightDedup?: boolean;

	/**
	 * Fastify モード**専用**のパース失敗ログ機能を有効化する。デフォルト false。
	 * `summaly()` が throw した、または結果が「汎用パスでスカスカ（OG/Twitter Card/`<title>` のいずれも取れず）」のとき
	 * ホスト + パス先頭 2 セグメントを key にして直近 N サンプルをプロセス内に蓄積する。
	 * プラグイン化候補のドメイン発見器として運用する。
	 *
	 * Note: ライブラリの `summaly()` 関数を直接呼び出す利用法では参照されない（無視される）。
	 */
	parseFailureLog?: boolean;

	/**
	 * パース失敗ログの最大グループ数（key 単位）。デフォルト 1000。
	 * 上限を超えたグループは LRU 風に最も古いものから捨てられる。
	 */
	parseFailureLogMaxGroups?: number;

	/**
	 * パース失敗ログ 1 グループあたりの最大サンプル数。デフォルト 5。
	 */
	parseFailureLogSamplesPerGroup?: number;

	/**
	 * パース失敗ログの永続化用 JSONL ファイルパス。指定すると `record()` のたびに 1 行 append される。
	 * 起動時に既存ファイルサイズを読み、`parseFailureLogJsonlMaxBytes` を超えていたら以降 append しない。
	 * 未指定の場合はメモリのみで永続化なし（プロセス再起動で消える）。
	 */
	parseFailureLogJsonlPath?: string;

	/**
	 * JSONL ファイルの最大バイト数。これを超えたら以降の append を停止する（ローテーションはしない）。
	 * 「気付いたタイミングで運用者が rm / mv する」運用想定。デフォルト 10 MiB。
	 */
	parseFailureLogJsonlMaxBytes?: number;

	/**
	 * 迂回候補ログ JSONL の出力先。`isFilteredFailure` 対象（4xx/5xx, timeout,
	 * SSRF block, type filter, network, connection_dropped）の失敗を 1 行ずつ append する。
	 * プラグイン候補ログ (`parseFailureLogJsonlPath`) とは別ファイルで純度を保つ設計。
	 *
	 * 用途: 「公開 HTML はブロックだが別 API で同等情報が取れる」パターン（npm の registry.npmjs.org 等）
	 * を後から発見する。`cat blocked.jsonl | jq -r '.url' | sort -u` 等の集計で運用。
	 *
	 * 各行に `category` (`SummalyErrorCategory`) と `errorName` を含めるため `jq -c 'select(.category == "bot_blocked")'`
	 * のような細分フィルタが可能。`parseFailureLog: true` のときのみ動作（既存ログと同じスイッチで有効化）。
	 */
	parseFailureLogBlockedJsonlPath?: string;

	/**
	 * 迂回候補ログ JSONL の最大バイト数。プラグイン候補ログ (`parseFailureLogJsonlMaxBytes`) とは
	 * 独立に効く。デフォルト 10 MiB。流量が多くなる可能性があるため監視必須。
	 */
	parseFailureLogBlockedJsonlMaxBytes?: number;

	/**
	 * PDF レスポンスのタイトル取得を有効化する（オプトイン）。
	 * `true` または環境変数 `SUMMALY_ENABLE_PDF=true` のいずれかが設定されている場合のみ
	 * PDF を type filter で許可し、`pdf-parse` で先頭メタデータからタイトルを取得する。
	 *
	 * デフォルト無効。PDF パースは巨大ファイル / 悪意ある PDF でメモリ・CPU を消費するため
	 * `contentLengthLimit` (受信前)・`useRange` (受信中)・5 秒 timeout・1 ページのみ等の多段防衛を入れているが、
	 * 「PDF を扱う／扱わない」の最終判断は運用者に委ねる方針。
	 */
	enablePdf?: boolean;

	/**
	 * `fallback_ua` 経路で送信するフォールバック UA。
	 *
	 * hedged race 時に `SummalyBot` 文字列を弾く WAF 等に対して `fallback_ua` 経路の UA として使われる。
	 * `undefined` または空文字列なら `fallback_ua` 経路は無効（プラグインが `pinnedUserAgent` を指定している
	 * 場合も `fallback_ua` は発火しない）。Fastify モードでは `[scraping.fallback]` から自動注入される。
	 */
	fallbackUserAgent?: string;

	/**
	 * @deprecated hedged race (phase18) 移行後は未使用（後方互換のため型のみ残置）。
	 */
	fallbackRetryCategories?: SummalyErrorCategory[];

	/**
	 * Outbound proxy 経路 (`proxy`) の設定。
	 *
	 * IP レピュテーション層の遮断（Vultr Tokyo IP からの amazon.co.jp 等）に対し、
	 * Cloudflare Workers にデプロイした薄い proxy 経由で取得する。
	 * `enabled === false` または `secret === ''` なら無効。詳細は `tools/cf-proxy-worker/README.md` 参照。
	 */
	proxyFallback?: import('@/utils/proxy-fallback.js').ProxyFallbackConfig;

	/**
	 * curl_cffi (libcurl-impersonate) 経路 (`curl_cffi`) の設定。
	 *
	 * TLS layer bot block (yodobashi 級の HTTP/2 INTERNAL_ERROR / 即時切断) に対し、
	 * `tools/curl-cffi-fetcher/` の Python CLI を spawn して Chrome / Firefox / Safari の
	 * TLS フィンガープリント (JA3) を偽装して取得する。`enabled === false` なら無効。
	 *
	 * production server には `uv` を別途インストールし、
	 * `cd tools/curl-cffi-fetcher && uv sync` で依存解決しておく必要がある。
	 * 詳細は `tools/curl-cffi-fetcher/README.md` 参照。
	 */
	curlCffiFallback?: import('@/utils/curl-cffi-fetch.js').CurlCffiFallbackConfig;

	/**
	 * 自宅回線リレー経路 (`home_relay`) の設定。
	 * `undefined` または `enabled === false` なら無効。
	 */
	homeRelay?: import('@/utils/home-relay.js').HomeRelayConfig;

	/**
	 * 薄口 (thin) 判定後のみ発火する Cloudflare Browser Run フォールバック設定。
	 * `undefined` または `enabled === false` なら無効（既存挙動に一切影響しない）。
	 */
	browserRender?: BrowserRenderConfig;

	/**
	 * Hedged race の champion 単独猶予期間 (ms) (phase18)。
	 * champion がこの時間内に valid な response を返さなければ、challengers (残り全 strategy) を
	 * 並列発火する。デフォルト 5000 (5 秒)。0 にすると即時並列発火 (debug / explore 用)。
	 */
	hedgedThresholdMs?: number;

	/**
	 * hedge 負の学習 (phase20.3) の抑制 TTL (ms)。全経路失敗した host はこの期間
	 * challenger fan-out を抑制し champion のみ発火する。デフォルト 3,600,000 (1 時間)。
	 */
	hedgeSuppressTtlMs?: number;

	/**
	 * @internal
	 * 経路学習キャッシュ + hedge race の記録 context を伝達する mutable side-channel。
	 * 通常 `summaly()` 内部で `{}` が割り当てられ、`scpaping()` レイヤが書き込み、`summaly()` が
	 * Summary 確定後に値を読んで `cache.recordX` を呼ぶ。
	 *
	 * **外部から渡すと** その object が共有され、`summaly()` 戻り後に呼出側でも `recState.hedgeFired` /
	 * `recState.hedgeOutcomes` / `recState.hedgeLatencyMs` 等を読み取れる。Fastify ハンドラで pino
	 * ログに hedge 情報を出すために phase18.1 で公開。library 利用者は通常触らない。
	 */
	_cacheRecording?: import('@/utils/domain-strategy-cache.js').CacheRecordingState;

	/**
	 * 経路学習キャッシュ設定。
	 *
	 * ドメイン (host + path prefix 1〜2 段) ごとに「成功した取得経路」を学習・永続化し、
	 * 次回以降のリクエストで第一選択肢として使うことで「初回 default UA で 20 秒空回り
	 * → fallback で成功」の時間損失を回避する。`enabled === false` なら従来カスケードのみ。
	 *
	 * 詳細は `docs/plans/phase14-domain-strategy-cache.md` 参照。
	 */
	domainStrategyCache?: import('@/utils/domain-strategy-cache.js').DomainStrategyCacheOptions;

	/**
	 * **Fastify モードの自身が公開されている URL ベース**。
	 * 例: `https://summaly.example.com`
	 *
	 * 設定すると、`renderEmbed` を実装したプラグイン (syosetu / kakuyomu / dlsite / iwara / komiflo / nijie / dmm 等) が
	 * Summary の `player.url` を `<embedBaseUrl>/embed?url=<encoded>` として組み立てる。
	 * 未設定の場合は player は無効化 (library mode のデフォルト挙動と同じ)。
	 *
	 * Fastify モードでは `[embed].publicUrl` から自動投入される。
	 *
	 * @see embedConfig
	 */
	embedBaseUrl?: string;

	/**
	 * **`/embed` エンドポイント設定** (Fastify モード専用)。
	 *
	 * `[embed]` TOML セクションから自動投入される。`enabled === false` なら `/embed` は 404 を返し、
	 * 対応プラグインが `renderEmbed` を実装していても player.url は組み立てられない (= 機能完全無効)。
	 * library mode (`summaly()` 関数直接呼び出し) では参照されない。
	 */
	embedConfig?: {
		/** embed エンドポイントを有効化するか。`false` で `/embed` が 404、player.url も生成しない */
		enabled: boolean;
		/** embed 対応プラグインの allowlist。空 / 未設定は **fail-close で無効** (= 全プラグインで embed 不可) */
		allowedPlugins: string[];
		/** CSP `frame-ancestors` 値の配列。`['*']` で任意 origin 許可、商用は明示制限推奨 */
		frameAncestors: string[];
	};
};

const DEFAULT_CACHE_MAX_AGE = 604800;
const DEFAULT_CACHE_ERROR_MAX_AGE = 3600;
const DEFAULT_IN_MEMORY_CACHE_MAX_ENTRIES = 1000;
const DEFAULT_PARSE_FAILURE_LOG_MAX_GROUPS = 1000;
const DEFAULT_PARSE_FAILURE_LOG_SAMPLES_PER_GROUP = 5;

type CacheEntry =
	| { kind: 'success'; value: SummalyResult }
	| { kind: 'error'; error: SerializableError };

/**
 * Fastify モードのエラーレスポンスに乗せるシリアライズ済みエラー。
 * - `message` / `name`: 既存フィールド（後方互換）
 * - `category`: クライアント (Misskey 等) が UI 出し分けに使う公開カテゴリ
 * - `statusCode`: `StatusError` のときのみ。HTTP 由来のエラーが上流のどのコードか分かる
 */
export interface SerializableError {
	message?: string;
	name?: string;
	category: SummalyErrorCategory;
	statusCode?: number;
}

/**
 * エラーをキャッシュ可能な形に変換する。
 * `Error` インスタンスは `JSON.stringify` で `{}` になりレスポンスから情報が消えるため、
 * `{ message, name, category, statusCode? }` の plain object に正規化して HIT/MISS で
 * レスポンスの一貫性を保つ。stack トレースは積み重ねでメモリ消費の遠因になるため捨てる。
 */
function serializableError(e: unknown): SerializableError {
	const message = e instanceof Error ? e.message : (typeof e === 'string' ? e : undefined);
	const name = e instanceof Error ? e.name : undefined;
	const statusCode = e instanceof StatusError ? e.statusCode : undefined;
	const category = categorizeError(message, name, statusCode);
	return {
		...(message !== undefined ? { message } : {}),
		...(name !== undefined ? { name } : {}),
		...(statusCode !== undefined ? { statusCode } : {}),
		category,
	};
}

function cacheControlHeader(maxAge: number): string {
	if (!Number.isFinite(maxAge) || maxAge < 0) {
		throw new RangeError(`cacheMaxAge / cacheErrorMaxAge must be a non-negative finite number, got ${maxAge}`);
	}
	return maxAge === 0 ? 'no-store' : `public, max-age=${maxAge}`;
}

/**
 * `summaly()` 内でリダイレクト解決に使う共通オプションを構築する。HEAD と GET fallback で
 * 同じ timeout / agent / accept ヘッダ / maxRedirects を使うため切り出している。
 */
function buildResolveRequestOptions(opts: SummalyOptions) {
	const timeout = opts.responseTimeout ?? DEFAULT_RESPONSE_TIMEOUT;
	const operationTimeout = opts.operationTimeout ?? DEFAULT_OPERATION_TIMEOUT;
	// enablePdf 真のときは Accept に application/pdf も含める（厳格なコンテントネゴシエーションサーバ向け）
	const acceptHeader = opts.enablePdf
		? 'text/html,application/xhtml+xml,application/pdf'
		: 'text/html,application/xhtml+xml';
	return {
		headers: {
			accept: acceptHeader,
			'user-agent': opts.userAgent ?? DEFAULT_BOT_UA,
			'accept-language': opts.lang ?? undefined,
		} as Record<string, string | undefined>,
		timeout: {
			lookup: timeout,
			connect: timeout,
			secureConnect: timeout,
			socket: timeout, // read timeout
			response: timeout,
			send: timeout,
			request: operationTimeout, // whole operation timeout
		},
		agent: getEffectiveAgent(),
		http2: false,
		retry: { limit: 0 },
		// 短縮 URL からの多段リダイレクトを制限（SSRF チェイン緩和）
		maxRedirects: 5,
	};
}

/**
 * 短縮 URL / 通常 URL を辿って最終 URL を解決する。
 *
 * 1. まず HEAD を試す（軽量、body を受信しない）
 * 2. HEAD が失敗した場合は GET に fallback する。`amzn.asia` のように HEAD には 404 を返すが
 *    GET には 301 でリダイレクトを返すサーバが存在するため。GET には `Range: bytes=0-0` を
 *    付けて body 受信量を最小化する
 * 3. SSRF（プライベート IP / Invalid IP）は握り潰さず即座に拒否する
 * 4. それ以外のエラー時は元の URL をそのまま返す（既存挙動互換）
 */
async function resolveRedirect(url: string, opts: SummalyOptions): Promise<string> {
	const reqOpts = buildResolveRequestOptions(opts);
	try {
		const res = await got.head(url, reqOpts);
		assertPublicIpResponse(res.ip);
		return res.url;
	} catch (e) {
		if (e instanceof StatusError && (e.statusMessage === 'Private IP Rejected' || e.statusMessage === 'Invalid IP')) {
			throw e;
		}
		// HEAD 失敗時の GET fallback
		try {
			const res = await got.get(url, {
				...reqOpts,
				headers: { ...reqOpts.headers, range: 'bytes=0-0' },
			});
			assertPublicIpResponse(res.ip);
			return res.url;
		} catch (e2) {
			if (e2 instanceof StatusError && (e2.statusMessage === 'Private IP Rejected' || e2.statusMessage === 'Invalid IP')) {
				throw e2;
			}
			return url;
		}
	}
}

/**
 * `SummalyOptions` からスクレイピング層 (`GeneralScrapingOptions`) へ伝搬する共通フィールドを切り出す。
 * `summaly()` と Fastify `/embed` の両経路でオプション伝搬漏れを防ぐ。
 */
function pickScrapingOptions(
	opts: SummalyOptions,
	extras?: { _cacheRecording?: CacheRecordingState; _embedBaseUrl?: string },
): GeneralScrapingOptions {
	return {
		lang: opts.lang,
		userAgent: opts.userAgent,
		responseTimeout: opts.responseTimeout,
		operationTimeout: opts.operationTimeout,
		contentLengthLimit: opts.contentLengthLimit,
		contentLengthRequired: opts.contentLengthRequired,
		useRange: opts.useRange,
		enablePdf: opts.enablePdf,
		fallbackUserAgent: opts.fallbackUserAgent,
		fallbackRetryCategories: opts.fallbackRetryCategories,
		proxyFallback: opts.proxyFallback,
		curlCffiFallback: opts.curlCffiFallback,
		homeRelay: opts.homeRelay,
		hedgedThresholdMs: opts.hedgedThresholdMs,
		hedgeSuppressTtlMs: opts.hedgeSuppressTtlMs,
		...(extras?._cacheRecording !== undefined ? { _cacheRecording: extras._cacheRecording } : {}),
		...(extras?._embedBaseUrl !== undefined ? { _embedBaseUrl: extras._embedBaseUrl } : {}),
	};
}

export const summalyDefaultOptions = {
	lang: null,
	followRedirects: true,
	plugins: [],
} as SummalyOptions;

/**
 * 経路学習キャッシュへ record する内部ヘルパ。
 * `cache != null && recordKey != null && !gateFailedNeutral` のときだけ動作する。
 *
 * - `recordCacheSuccess`: strategy も必須 (= cache hit success / cascade success のいずれかを経由した)
 * - `recordCacheFailure`: strategy 不要 (= 既存 entry の連続失敗カウントを増やすだけ)
 *
 * gate-fail neutrality: cache hit がゲート不通過だった場合は entry を「config 復帰時の再利用候補」
 * として温存するため両 record をスキップする。
 */
function recordCacheSuccess(state: CacheRecordingState): void {
	if (state.gateFailedNeutral === true) return;
	if (state.skipRecordSuccess === true) return;
	if (state.recordKey == null || state.strategy == null) return;
	const cache = getActiveCache();
	if (cache == null) return;
	cache.recordSuccess(state.recordKey, state.strategy);
}

function recordCacheFailure(state: CacheRecordingState): void {
	if (state.gateFailedNeutral === true) return;
	if (state.recordKey == null) return;
	const cache = getActiveCache();
	if (cache == null) return;
	cache.recordFailure(state.recordKey);
}

function sanitizeSummaryUrls(summary: Awaited<ReturnType<typeof general>>): void {
	if (summary == null) return;
	// 結果に含まれる URL を sanitize（https/http/data:<10KB> のみ許可）
	summary.icon = sanitizeUrl(summary.icon);
	summary.thumbnail = sanitizeUrl(summary.thumbnail);
	if (summary.player.url != null) {
		const sanitizedPlayer = sanitizeUrl(summary.player.url);
		if (sanitizedPlayer == null) {
			// URL が弾かれたら allow / 寸法も残さずプレーヤー全体をリセットする
			// （url が null なのに allow が残ると利用側が誤って permission を渡す可能性がある）
			summary.player = { url: null, width: null, height: null, allow: [] };
		} else {
			summary.player.url = sanitizedPlayer;
		}
	}
	if (summary.medias != null) {
		summary.medias = summary.medias
			.map(u => sanitizeUrl(u))
			.filter((u): u is string => u != null);
	}
}

const BROWSER_RENDER_FETCH_ERROR_ALLOWLIST: ReadonlySet<string> = new Set([
	'bot_blocked',
	'timeout',
	'connection_dropped',
]);

function classifyFetchErrorForBrowserRender(err: unknown): string {
	const message = err instanceof Error ? err.message : undefined;
	const name = err instanceof Error ? err.name : undefined;
	const statusCode = err instanceof StatusError ? err.statusCode : undefined;
	// 429 はブラウザ描画でも回避しにくいため bot_blocked と分離して除外する
	if (statusCode === 429 || (message != null && /^\s*429\b/.test(message))) {
		return 'rate_limited';
	}
	return categorizeError(message, name, statusCode);
}

/**
 * 取得がエラーで終わったとき、Browser Run で描画し直す価値があるか。
 * 確定的な失敗を除くだけでなく、許可リストの種別のみ通す。
 * 全経路失敗 (`HedgedRaceAllFailedError`) は最頻値の種別 (同数はすべて) が許可リストにあるときだけ許可する。
 */
export function shouldRenderAfterFetchError(err: unknown): boolean {
	if (err instanceof HedgedRaceAllFailedError) {
		if (err.causes.length === 0 || err.causes.some((c) => isFinalError(c.error))) return false;
		const counts = new Map<string, number>();
		let maxCount = 0;
		for (const c of err.causes) {
			const category = classifyFetchErrorForBrowserRender(c.error);
			const next = (counts.get(category) ?? 0) + 1;
			counts.set(category, next);
			if (next > maxCount) maxCount = next;
		}
		for (const [category, count] of counts) {
			if (count === maxCount && !BROWSER_RENDER_FETCH_ERROR_ALLOWLIST.has(category)) {
				return false;
			}
		}
		return true;
	}
	if (isFinalError(err)) return false;
	return BROWSER_RENDER_FETCH_ERROR_ALLOWLIST.has(classifyFetchErrorForBrowserRender(err));
}

/**
 * description・サムネイル・player のどれかがあるか。取得エラー後の描画では、
 * bot block のページ (title だけの「Access Denied」など) を救援結果として返さないよう、これを要求する。
 */
function hasRichContent(result: SummalyResult): boolean {
	if (result.description != null && result.description !== '') return true;
	if (result.thumbnail != null && result.thumbnail !== result.icon) return true;
	return result.player.url != null;
}

/** 救えなかった head の手がかり。WAF のチャレンジ画面などが返ったかを本番のログで見分けるため */
function summarizeRenderedHead(headHtml: string): BrowserRenderHeadSummary {
	let title = '';
	const og: string[] = [];
	try {
		const $ = cheerio.load(headHtml);
		title = $('title').first().text().replace(/\s+/g, ' ').trim().slice(0, 80);
		for (const name of ['title', 'description', 'image']) {
			if ($(`meta[property="og:${name}"]`).attr('content')) og.push(name);
		}
	} catch {
		// 手がかりが取れなくても判定には影響しない
	}
	return { bytes: Buffer.byteLength(headHtml, 'utf8'), title, og };
}

interface BrowserRenderAttemptResult {
	result: SummalyResult | null;
	record: BrowserRenderOutcomeRecord;
}

const inFlightBrowserRenderByKey = new Map<string, Promise<BrowserRenderAttemptResult>>();

/**
 * 通常 1 回の summaly() で Browser Run 判定は最大 1 回だが、2 回目が生じた場合は後勝ちで上書きする。
 */
function recordBrowserRenderOutcome(
	recState: CacheRecordingState | undefined,
	record: BrowserRenderOutcomeRecord,
): void {
	if (recState === undefined) return;
	recState.browserRender = record;
}

/** 重複排除で共有した結果にも、共有元ではなく自分が一致したプラグイン名を付ける */
function withPluginName(record: BrowserRenderOutcomeRecord, pluginName: string | undefined): BrowserRenderOutcomeRecord {
	return pluginName !== undefined && pluginName !== '' ? { ...record, plugin: pluginName } : record;
}

function cloneSummalyResult(result: SummalyResult): SummalyResult {
	return {
		...result,
		player: {
			...result.player,
			allow: [...result.player.allow],
		},
		...(result.medias !== undefined ? { medias: [...result.medias] } : {}),
	};
}

async function tryBrowserRenderFallback(
	actualUrl: string,
	parsedUrl: URL,
	cfg: BrowserRenderConfig,
	scrapingOptions: GeneralScrapingOptions,
	trigger: BrowserRenderTrigger,
	cacheRecording?: CacheRecordingState,
	extras?: { pluginName?: string; probe?: boolean; firstErrorRenders?: boolean },
): Promise<SummalyResult | null> {
	if (!cfg.enabled || cfg.secret === '' || cfg.url === '') return null;
	// 直行も取得エラーの代わりに描画するので、取得エラー側の予算と救援の条件を使う
	const fetchErrorSide = trigger !== 'thin';
	if (fetchErrorSide && !isBrowserRenderFetchErrorEnabled(cfg)) return null;
	const decorate = (record: BrowserRenderOutcomeRecord): BrowserRenderOutcomeRecord => {
		const named = withPluginName(record, extras?.pluginName);
		return extras?.probe === true ? { ...named, probe: true } : named;
	};
	const inFlightKey = `${trigger}\n${actualUrl}`;
	const existingInFlight = inFlightBrowserRenderByKey.get(inFlightKey);
	if (existingInFlight !== undefined) {
		const sharedAttempt = await existingInFlight;
		recordBrowserRenderOutcome(cacheRecording, decorate({ ...sharedAttempt.record, shared: true }));
		return sharedAttempt.result == null ? null : cloneSummalyResult(sharedAttempt.result);
	}

	const startedAt = Date.now();
	const lockWaitMs = Math.min(DEFAULT_BROWSER_RENDER_MAX_QUEUE_WAIT_MS, cfg.timeoutMs);

	const task = (async (): Promise<BrowserRenderAttemptResult> => {
		const locked = await withBrowserRenderHostLock<BrowserRenderAttemptResult>(
			parsedUrl.hostname,
			lockWaitMs,
			async () => {
				const remainingTimeoutMs = cfg.timeoutMs - Math.max(0, Date.now() - startedAt);
				if (remainingTimeoutMs <= 0) {
					logBrowserRenderFailure({ reason: 'job_timeout' });
					return { result: null, record: { trigger, outcome: 'skipped', reason: 'job_timeout' } };
				}

				if (trigger === 'fetch_error') {
					const decision = recordBrowserRenderFetchError(parsedUrl.hostname, Date.now(), {
						firstErrorRenders: extras?.firstErrorRenders === true,
					});
					if (!decision.allow) {
						logBrowserRenderFailure({ reason: decision.reason });
						return { result: null, record: { trigger, outcome: 'skipped', reason: decision.reason } };
					}
				} else if (isBrowserRenderHostNegative(parsedUrl.hostname)) {
					logBrowserRenderFailure({ reason: 'negative_host' });
					return { result: null, record: { trigger, outcome: 'skipped', reason: 'negative_host' } };
				}

				const effectiveCfg = remainingTimeoutMs === cfg.timeoutMs ? cfg : { ...cfg, timeoutMs: remainingTimeoutMs };
				let failureLog: BrowserRenderFailureLog | undefined;
				const rendered = await fetchBrowserRenderHead(actualUrl, effectiveCfg, {
					trigger,
					onFailureLog: (info) => {
						failureLog = info;
					},
				});
				if (rendered == null) {
					return {
						result: null,
						record: {
							trigger,
							outcome: failureLog?.workerCalled === true ? 'failed' : 'skipped',
							reason: failureLog?.reason ?? 'unknown',
							...(failureLog?.status !== undefined ? { status: failureLog.status } : {}),
							...(failureLog?.error !== undefined ? { error: failureLog.error } : {}),
						},
					};
				}

				const unrescuable = (reason: BrowserRenderUnrescuableReason): BrowserRenderAttemptResult => {
					markBrowserRenderHostUnrescuable(parsedUrl.hostname, Date.now(), trigger);
					return {
						result: null,
						record: {
							trigger,
							outcome: 'unrescuable',
							reason,
							status: rendered.status,
							browserMs: rendered.browserMs,
							head: summarizeRenderedHead(rendered.headHtml),
						},
					};
				};

				if (rendered.headHtml.trim() === '') {
					return unrescuable('empty_head');
				}

				let renderedSummary: Awaited<ReturnType<typeof general>>;
				try {
					const $ = cheerio.load(rendered.headHtml);
					const syntheticRes = {
						$,
						response: {
							headers: {},
							statusCode: rendered.status,
							url: rendered.finalUrl,
						},
					} as unknown as Parameters<typeof parseGeneral>[1];
					// 取得エラー側では元のホストが弾いている前提なので、favicon の HEAD と oEmbed の取得を送らない
					renderedSummary = await parseGeneral(new URL(rendered.finalUrl), syntheticRes, {
						...scrapingOptions,
						skipOriginAuxRequests: fetchErrorSide,
					});
				} catch {
					return unrescuable('parse_failed');
				}

				if (renderedSummary == null) {
					return unrescuable('no_summary');
				}

				sanitizeSummaryUrls(renderedSummary);
				const renderedResult = Object.assign(renderedSummary, {
					url: actualUrl,
				});
				if (isThinSummary(renderedResult)) {
					return unrescuable('thin_result');
				}
				if (fetchErrorSide && !hasRichContent(renderedResult)) {
					return unrescuable('no_rich_content');
				}
				recordBrowserRenderRescue(parsedUrl.hostname, trigger);
				return {
					result: renderedResult,
					record: {
						trigger,
						outcome: 'rescued',
						status: rendered.status,
						browserMs: rendered.browserMs,
					},
				};
			},
			() => logBrowserRenderFailure({ reason: 'host_lock_wait_timeout' }),
		);
		return locked ?? { result: null, record: { trigger, outcome: 'skipped', reason: 'host_lock_wait_timeout' } };
	})();

	inFlightBrowserRenderByKey.set(inFlightKey, task);
	try {
		const attempt = await task;
		recordBrowserRenderOutcome(cacheRecording, decorate({ ...attempt.record }));
		return attempt.result == null ? null : cloneSummalyResult(attempt.result);
	} finally {
		if (inFlightBrowserRenderByKey.get(inFlightKey) === task) {
			inFlightBrowserRenderByKey.delete(inFlightKey);
		}
	}
}

/**
 * Summarize an web page
 */
export const summaly = async (url: string, options?: SummalyOptions): Promise<SummalyResult> => {
	if (options?.agent) setAgent(options.agent);

	const opts = { ...summalyDefaultOptions, ...options };

	// allowedPlugins: 組み込みプラグインのみフィルタする。
	// undefined なら全 builtinPlugins を採用、配列なら name で絞り込み、空配列なら 0 件。
	// 外部から渡された opts.plugins はカスタム性を尊重してフィルタしない（カスタムプラグインの導入者責任）。
	const allowedPlugins = opts.allowedPlugins;
	const filteredBuiltins = allowedPlugins
		? builtinPlugins.filter(p => p.name != null && allowedPlugins.includes(p.name))
		: builtinPlugins;
	const plugins = filteredBuiltins.concat(opts.plugins || []);

	let actualUrl = url;
	// followRedirects が true、または公式短縮 URL ホストの場合はリダイレクト解決を行う。
	// Fastify モード（followRedirects: false）でも、サービス公式の短縮 URL に限り
	// 解決後の URL でプラグインマッチングが行われるようにする。
	let initialHost = '';
	let initialUrl: URL | null = null;
	try {
		initialUrl = new URL(url);
		initialHost = initialUrl.hostname;
	} catch { /* malformed URL は後続の new URL で throw する */ }

	// **`skipRedirectResolution = true` を宣言したプラグイン**が初期 URL にマッチする場合は、
	// HEAD/GET probe をスキップする。yodobashi のように TLS layer で bot 切断する
	// 終端確定 URL に対して、resolveRedirect の HEAD/GET probe が timeout (20 秒) まで空回りする
	// 純損失を回避する。terminal URL を持つプラグインのみが宣言する想定 (短縮 URL 系プラグインでは
	// 絶対に有効化しないこと、その場合 resolveRedirect が必須)。
	const skipResolvePlugin = initialUrl != null
		? plugins.find(p => p.skipRedirectResolution === true && p.test(initialUrl as URL))
		: undefined;

	const shouldResolve = !skipResolvePlugin
		&& (opts.followRedirects || KNOWN_SHORT_HOSTS.has(initialHost));
	if (shouldResolve) {
		actualUrl = await resolveRedirect(url, opts);
	}

	const _url = new URL(actualUrl);

	// Find matching plugin (常に登録順で最初にマッチしたプラグインを採用する規約を守る)
	const match = plugins.find(plugin => plugin.test(_url));

	// Get summary
	// `opts.followRedirects` は summaly レイヤの初期 HEAD 解決フラグであり、scpaping には伝播させない。
	const cacheRecording: CacheRecordingState = opts._cacheRecording ?? {};
	const scrapingOptions = pickScrapingOptions(opts, {
		_cacheRecording: cacheRecording,
		_embedBaseUrl: opts.embedBaseUrl,
	});

	const browserRender = opts.browserRender?.enabled === true ? opts.browserRender : undefined;
	// プラグインの URL は、プラグインが `browserRenderOnFetchError` を宣言したときだけ取得エラー側の描画の対象にする
	const fetchErrorRenderable = browserRender !== undefined && (!match || match.browserRenderOnFetchError === true);
	const pluginName = match?.name;

	// 取得エラーのあとの描画で続けて救えたホストは、通常の経路のタイムアウトを待たずに描画する。
	// 見送り・失敗・救えなかったときはこの要求だけ通常の経路に戻り、同じ要求で 2 回目の描画はしない
	let directMode: BrowserRenderDirectMode = 'none';
	let directAttempted = false;
	if (fetchErrorRenderable && isBrowserRenderFetchErrorEnabled(browserRender)) {
		directMode = shouldRenderDirect(_url.hostname);
	}
	if (directMode === 'direct' && browserRender !== undefined) {
		directAttempted = true;
		const rescued = await tryBrowserRenderFallback(actualUrl, _url, browserRender, scrapingOptions, 'direct', cacheRecording, { pluginName });
		if (rescued != null) {
			return rescued;
		}
	}
	const probe = directMode === 'probe';

	let summary: Awaited<ReturnType<typeof general>>;
	try {
		summary = await (match ? match.summarize : general)(_url, scrapingOptions);
	} catch (err) {
		// summaly() レイヤの try/catch: scpaping や parseGeneral から throw されたエラーを catch して
		// cache.recordFailure を呼び出してから再 throw する。HTTP 完全失敗 (cache hit fail + cascade fail) は
		// ここに到達するため、N 連続失敗で entry が破棄される動線が成立する。
		recordCacheFailure(cacheRecording);
		// 全経路が失敗したときも、確定的な失敗でなければ Browser Run で描画し直す (fail mode J の SPA を救うため)
		if (fetchErrorRenderable && !directAttempted && shouldRenderAfterFetchError(err)) {
			const rescued = await tryBrowserRenderFallback(
				actualUrl, _url, browserRender, scrapingOptions, 'fetch_error', cacheRecording,
				// 宣言したプラグインは救えることを確かめてあるので、2 回目の取得エラーまで待たない
				{ pluginName, probe, firstErrorRenders: match !== undefined },
			);
			if (rescued != null) {
				return rescued;
			}
		}
		throw err;
	}

	if (summary == null) {
		// プラグイン dispatcher が `null` を返したケース。HTTP は成功したが summarize 不能 → failure 扱い。
		recordCacheFailure(cacheRecording);
		throw new Error('failed summarize');
	}

	sanitizeSummaryUrls(summary);

	const result = Object.assign(summary, {
		url: actualUrl,
	});

	// 経路学習キャッシュ記録:
	// Summary が thin (= OG/Twitter Card/<title> いずれも取れず) なら strategy が不適切 → recordFailure。
	// Summary が good なら recordSuccess。gate-fail neutrality は recordCacheSuccess / Failure の中で守られる。
	// **重要**: `isThinSummary` 内部は `summary.url` を `URL.hostname` として参照して
	// `title === host` の判定を行うため、`result` (= summary に actualUrl を含めた) を渡す必要がある。
	// 順序を入れ替えて `summary` を直接渡すと `summary.url` が undefined で thin 判定が壊れる。
	if (isThinSummary(result)) {
		recordCacheFailure(cacheRecording);
		if (!match && browserRender !== undefined && !directAttempted) {
			const rescued = await tryBrowserRenderFallback(actualUrl, _url, browserRender, scrapingOptions, 'thin', cacheRecording, { probe });
			if (rescued != null) {
				return rescued;
			}
		}
	} else {
		recordCacheSuccess(cacheRecording);
		if (fetchErrorRenderable) {
			recordBrowserRenderNormalSuccess(_url.hostname);
			if (probe) {
				recordBrowserRenderOutcome(cacheRecording, {
					trigger: 'direct',
					outcome: 'skipped',
					reason: 'normal_path_recovered',
					probe: true,
					...(pluginName !== undefined && pluginName !== '' ? { plugin: pluginName } : {}),
				});
			}
		}
	}

	return result;
};

/**
 * hedge race の発火 / 勝者 / 各経路の outcome / latency を pino に構造化ログ出力 (phase18.1)。
 *
 * `recState.hedgeFired` が `true` のとき (= champion が threshold 内に valid を返せず challenger 並列発火)
 * のみログを出す (定常状態の champion 即勝ちでは何も出さない、ログ spam 抑制)。
 *
 * 出力フィールド:
 * - `hedge_fired`: true 固定 (このログが出る = hedge 発火)
 * - `champion`: cache hit があれば hit.entry.strategy、cache miss なら 'default'
 * - `winner`: 最終的に勝った strategy
 * - `outcomes`: 各経路の最終状態 (`valid` / `invalid` / `error` / `gate_failed`)
 * - `latency_ms`: 各経路の completion latency
 * - `url`: sanitize 済み URL (PII 除去)
 *
 * 用途: 「どの経路が gate_failed か」「curl_cffi が起動しているか」「各経路の latency 分布」の本番診断。
 */
function logHedgeIfFired(
	req: FastifyRequest,
	url: string,
	recState: CacheRecordingState,
): void {
	if (recState.hedgeFired !== true) return;
	req.log.info(
		{
			hedge_fired: true,
			winner: recState.strategy,
			outcomes: recState.hedgeOutcomes,
			latency_ms: recState.hedgeLatencyMs,
			// 各 strategy の error message (本番診断必須、phase18.1)。outcomes: 'error' の strategy について
			// 「なぜ」が分かるよう error.message を string で出力。
			errors: recState.hedgeErrors,
			// phase20.3 hedge 負の学習: この全経路失敗で抑制エントリを新規登録した / 全経路 429 だった。
			// undefined のフィールドは pino が出力しないため、登録時のみログに現れる
			suppress_registered: recState.hedgeSuppressRegistered,
			suppress_all_429: recState.hedgeSuppressAll429,
			url: sanitizeUrlForLog(url),
		},
		'hedge race fired',
	);
}

/**
 * Browser Run の判定結果と見送り理由を pino に info 出力する。
 * 対象 URL は `sanitizeUrlForLog` でクエリ・fragment・認証情報を除去し、secret・署名・head_html は出さない。
 */
function logBrowserRenderIfAttempted(
	req: FastifyRequest,
	url: string,
	recState: CacheRecordingState,
): void {
	const br = recState.browserRender;
	if (br === undefined) return;
	req.log.info(
		{
			browser_render: {
				trigger: br.trigger,
				outcome: br.outcome,
				...(br.reason !== undefined ? { reason: br.reason } : {}),
				...(br.status !== undefined ? { status: br.status } : {}),
				...(br.browserMs !== undefined ? { browser_ms: br.browserMs } : {}),
				...(br.error !== undefined ? { error: br.error } : {}),
				...(br.shared === true ? { shared: true } : {}),
				...(br.plugin !== undefined ? { plugin: br.plugin } : {}),
				...(br.probe === true ? { probe: true } : {}),
				...(br.head !== undefined ? { head: br.head } : {}),
			},
			url: sanitizeUrlForLog(url),
		},
		'browser render',
	);
}

// eslint-disable-next-line import/no-default-export
export default function (fastify: FastifyInstance, options: SummalyOptions, done: (err?: Error) => void) {
	const successMaxAge = options.cacheMaxAge ?? DEFAULT_CACHE_MAX_AGE;
	const errorMaxAge = options.cacheErrorMaxAge ?? DEFAULT_CACHE_ERROR_MAX_AGE;

	let successCacheHeader: string;
	let errorCacheHeader: string;
	let cache: LRUCache<string, CacheEntry> | null;
	try {
		successCacheHeader = cacheControlHeader(successMaxAge);
		errorCacheHeader = cacheControlHeader(errorMaxAge);
		if (
			options.sqliteCacheMaxEntries !== undefined
			&& (!Number.isInteger(options.sqliteCacheMaxEntries) || options.sqliteCacheMaxEntries < 1)
		) {
			throw new RangeError(`sqliteCacheMaxEntries must be a positive integer, got ${options.sqliteCacheMaxEntries}`);
		}
		// インメモリキャッシュ（プラグインスコープ singleton）。
		// TTL は各 set() 呼び出しで成功 / エラー個別に指定するため、コンストラクタには渡さない。
		// オプション検証を SqliteSummaryCache.open() より前に済ませる。
		cache = options.inMemoryCache
			? new LRUCache<string, CacheEntry>({
				max: options.inMemoryCacheMaxEntries ?? DEFAULT_IN_MEMORY_CACHE_MAX_ENTRIES,
			})
			: null;
	} catch (e) {
		done(e as Error);
		return;
	}

	const setup = (sqliteCache: SqliteSummaryCache<CacheEntry> | null): void => {
		if (sqliteCache != null) {
			fastify.addHook('onClose', async () => {
				sqliteCache.close();
			});
		}

		// in-flight リクエスト dedup の Map（プラグインスコープ singleton）。
		// LRU と独立に効くため、キャッシュ無効でも同 URL の並列 origin アクセスを 1 本化できる。
		// `inFlightDedup` 未指定はデフォルト true。
		const dedupEnabled = options.inFlightDedup ?? true;
		const inFlight: Map<string, Promise<CacheEntry>> | null = dedupEnabled
			? new Map<string, Promise<CacheEntry>>()
			: null;

		// X-Cache ヘッダはキャッシュ（L1 / L2）か dedup のいずれかが有効なときに付与する
		const emitCacheHeader = cache != null || sqliteCache != null || inFlight != null;

		// パース失敗ログ集約（プラグインスコープ singleton、迂回候補ログを併設）
		const parseFailureLog: ParseFailureLog | null = options.parseFailureLog
			? new ParseFailureLog({
				maxGroups: options.parseFailureLogMaxGroups ?? DEFAULT_PARSE_FAILURE_LOG_MAX_GROUPS,
				samplesPerGroup: options.parseFailureLogSamplesPerGroup ?? DEFAULT_PARSE_FAILURE_LOG_SAMPLES_PER_GROUP,
				jsonlPath: options.parseFailureLogJsonlPath,
				jsonlMaxBytes: options.parseFailureLogJsonlMaxBytes,
				blockedJsonlPath: options.parseFailureLogBlockedJsonlPath,
				blockedJsonlMaxBytes: options.parseFailureLogBlockedJsonlMaxBytes,
			})
			: null;

		// 経路学習キャッシュの自動インスタンス化。
		// `[scraping.strategy_cache].enabled = true` を読み取って `DomainStrategyCache` を作成し、
		// モジュールレベル singleton (`setActiveCache`) に登録する。`scpaping()` は `getActiveCache()` で
		// 取得して lookup する。Fastify サーバ起動時に 1 回だけ実行される (プラグインスコープ singleton)。
		//
		// **設計判断**: `setActiveCache` はモジュールレベル singleton のため、複数 Fastify インスタンスを
		// 同一プロセスで起動すると **後勝ち** になる。本ユースケースは想定していない (1 プロセス 1 Fastify)。
		// 既存の `setAgent` パターンと同じ前提。
		const strategyCacheOpts = options.domainStrategyCache;
		if (strategyCacheOpts != null && strategyCacheOpts.enabled) {
		// `bootstrapPath` 未指定時はリポ同梱 `data/domain-strategy-bootstrap.jsonl` を自動解決する。
		// 同梱ファイルが見つからない (= カスタムビルド等) なら `undefined` のまま → bootstrap なし扱い。
		// `runtimePath` 未指定時は永続化なし (in-memory のみ) として解釈される。
		// `cache` の中間変数を省いてシャドーイング (Fastify cache LRU との衝突) を回避
			setActiveCache(new DomainStrategyCache({
				maxEntries: strategyCacheOpts.maxEntries,
				bootstrapPath: strategyCacheOpts.bootstrapPath ?? getDefaultBootstrapPath(),
				runtimePath: strategyCacheOpts.runtimePath,
				consecutiveFailureThreshold: strategyCacheOpts.consecutiveFailureThreshold,
				compactionThreshold: strategyCacheOpts.compactionThreshold,
			}));
		}

		// `embedConfig.allowedPlugins` を auto-fill（呼び出し元の options オブジェクトを直接 mutate しない）
		const effectiveEmbedConfig = (options.embedConfig != null && options.embedConfig.enabled)
			? {
				...options.embedConfig,
				allowedPlugins: builtinPlugins
					.filter(p => p.name != null && p.renderEmbed != null && (options.allowedPlugins === undefined || options.allowedPlugins.includes(p.name)))
					.map(p => p.name as string),
			}
			: options.embedConfig;

		function respondWithEntry(reply: FastifyReply, entry: CacheEntry) {
			if (entry.kind === 'success') {
				reply.header('Cache-Control', successCacheHeader);
				return entry.value;
			}
			reply.header('Cache-Control', errorCacheHeader);
			return reply.status(500).send({ error: entry.error });
		}

		fastify.get<{
			Querystring: {
				url?: string;
				lang?: string;
			};
		}>('/', async (req, reply) => {
			const url = req.query.url as string;
			// eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
			if (url == null) {
				reply.header('Cache-Control', errorCacheHeader);
				return reply.status(400).send({
					error: 'url is required',
				});
			}

			const lang = req.query.lang as string | undefined;
			// buildCacheKey が null を返す（不正 URL）場合は LRU / dedup どちらもスキップして summaly() に委ねる
			const cacheKey = emitCacheHeader ? buildCacheKey(url, lang) : null;

			// 1. L1 LRU キャッシュヒット（SQLite には触らない）
			if (cache && cacheKey != null) {
				const hit = cache.get(cacheKey);
				if (hit != null) {
					reply.header('X-Cache', 'HIT');
					return respondWithEntry(reply, hit);
				}
			}

			// 2. in-flight 待ち（先頭リクエストの結果を共有して origin / SQLite に行かない）
			if (inFlight && cacheKey != null) {
				const pending = inFlight.get(cacheKey);
				if (pending != null) {
					const entry = await pending;
					reply.header('X-Cache', 'HIT-COALESCED');
					return respondWithEntry(reply, entry);
				}
			}

			// 3. L2 SQLite 永続キャッシュヒット（HIT 時は残り TTL で L1 へ書き戻す）
			if (sqliteCache && cacheKey != null) {
				const l2Hit = sqliteCache.get(cacheKey);
				if (l2Hit != null) {
					if (cache && l2Hit.remainingTtlMs > 0) {
						cache.set(cacheKey, l2Hit.entry, { ttl: l2Hit.remainingTtlMs });
					}
					reply.header('X-Cache', 'HIT');
					return respondWithEntry(reply, l2Hit.entry);
				}
			}

			// 4. 完全な MISS（L1・dedup・L2 どれも HIT しなかった、またはすべて無効）。
			//    dedup 有効時は先頭として inFlight にエントリを登録し、後続の並列リクエストに共有する。
			const fetchEntry = async (): Promise<CacheEntry> => {
				const recState: CacheRecordingState = {};
				try {
					const summary = await summaly(url, {
						lang,
						followRedirects: false,
						...options,
						_cacheRecording: recState,
					});
					logHedgeIfFired(req, url, recState);
					logBrowserRenderIfAttempted(req, url, recState);
					// 最初のリクエスト者のトラッキングパラメータが後続ユーザーへ漏れないよう、
					// キャッシュ格納・返却する `url` からのみ除去する（origin へ渡す `url` は不変）。
					const sanitizedSummary: SummalyResult = {
						...summary,
						url: stripTrackingParams(summary.url),
					};
					return { kind: 'success', value: sanitizedSummary };
				} catch (e) {
					logHedgeIfFired(req, url, recState);
					logBrowserRenderIfAttempted(req, url, recState);
					// pino へエラーを構造化ログ出力。
					// MISS 経路でしか呼ばれないので LRU/dedup HIT 時は再ログされない（spam 抑制）。
					// ログレベルは chooseLogLevel で category 由来 (4xx=info / 5xx・timeout=warn / 想定外=error)。
					// URL は sanitizeUrlForLog で query/fragment/auth を除去（PII 漏洩防止）。
					//
					// **err は手動シリアライズ**: pino のデフォルト `errSerializer` は got の `RequestError`
					// の `options.url` などを列挙可能プロパティとして含めて出力するため、対象 URL のクエリ
					// （token / session 等）が漏れる経路がある。
					// `name` / `message` / `stack` / `statusCode` だけを明示的に渡すことで漏洩経路を遮断する。
					// `type` は pino の慣例フィールド（errSerializer 互換）。Error クラス名を入れることで
					// jq での grep が `select(.err.type == "StatusError")` の形で書けるようになる。
					const level = chooseLogLevel(e);
					const statusCode = e instanceof StatusError ? e.statusCode : undefined;
					const errInfo = e instanceof Error
						? { type: e.name, name: e.name, message: e.message, stack: e.stack, ...(statusCode !== undefined ? { statusCode } : {}) }
						: { type: 'NonError', name: 'NonError', message: String(e) };
					req.log[level](
						{ err: errInfo, url: sanitizeUrlForLog(url), lang, statusCode },
						'summaly error',
					);
					return { kind: 'error', error: serializableError(e) };
				}
			};

			const storeInCaches = (key: string, cacheEntry: CacheEntry): void => {
				const ttlMs = cacheEntry.kind === 'success' ? successMaxAge * 1000 : errorMaxAge * 1000;
				if (ttlMs <= 0) return;
				if (cache) {
					cache.set(key, cacheEntry, { ttl: ttlMs });
				}
				if (sqliteCache) {
					sqliteCache.set(key, cacheEntry, ttlMs);
				}
			};

			let entry: CacheEntry;
			if (inFlight && cacheKey != null) {
			// fetchEntry は内部で try/catch して常に resolve する（reject しない）ため
			// await が throw する可能性は無く、明示的な try/finally は不要。
			// 順序: L1/L2 set → inFlight delete。delete 直後の新規リクエストが HIT で拾えるよう
			// キャッシュを先に埋めてから inFlight Map から外す。
				const promise = fetchEntry();
				inFlight.set(cacheKey, promise);
				entry = await promise;
				storeInCaches(cacheKey, entry);
				inFlight.delete(cacheKey);
			} else {
				entry = await fetchEntry();
				if (cacheKey != null) {
					storeInCaches(cacheKey, entry);
				}
			}

			// パース失敗ログ記録 — MISS 経路で実際に summaly() を呼んだケースだけ記録（cache/inflight HIT は重複記録しない）。
			// `record()` 内部で振り分け:
			//   - thin / 非フィルタ throw → プラグイン候補（in-memory + candidate JSONL）
			//   - フィルタ対象 throw（4xx/5xx, timeout, SSRF, type filter, network, connection_dropped）
			//     → 迂回候補（blocked JSONL のみ、in-memory には混ぜない）
			// 呼出側はカテゴリ判定ロジックを持たず、`record()` に判定材料 (message/name/statusCode) を渡すだけ。
			if (parseFailureLog != null) {
				if (entry.kind === 'error') {
					const errPayload = entry.error;
					const message = typeof errPayload.message === 'string' ? errPayload.message : undefined;
					const name = typeof errPayload.name === 'string' ? errPayload.name : undefined;
					const statusCode = typeof errPayload.statusCode === 'number' ? errPayload.statusCode : undefined;
					parseFailureLog.record(url, 'throw', message, name, statusCode);
				} else if (isThinSummary(entry.value)) {
					parseFailureLog.record(url, 'thin');
				}
			}

			if (emitCacheHeader) {
				reply.header('X-Cache', 'MISS');
			}
			return respondWithEntry(reply, entry);
		});

		// パース失敗の集約参照は `parseFailureLogJsonlPath` の JSONL ファイル経由で行う（旧エンドポイント移行は DEPRECATED.md 参照）。
		// `ParseFailureLog.snapshot()` メソッドはテスト・デバッグ用に残置。

		// バージョン確認エンドポイント。デプロイされている summaly のコミットハッシュと
		// コミットメッセージを返す。「いま動いているのは何のバージョン?」を確認する用途。
		// 機微な情報は含まず、Cache-Control: no-store でキャッシュ無効化（再起動毎に値が変わるため）。
		fastify.get('/v', async (_req, reply) => {
			reply.header('Cache-Control', 'no-store');
			return {
				version: _VERSION_,
				commit: _GIT_COMMIT_,
				message: _GIT_MESSAGE_,
			};
		});

		// **`/embed?url=<URL>` エンドポイント**:
		// 対応プラグインが `renderEmbed` を実装している URL に対して、JS なし HTML+CSS で
		// プレイヤー iframe 用のページを返す。Misskey の embed 表示に直接埋め込まれる前提。
		//
		// 設計詳細は `docs/plans/phase13.1-syosetu-embed.md` 参照。
		//
		// **CSP / セキュリティ**:
		// - `Content-Security-Policy: default-src 'none'` で script を構造的にブロック
		// - `style-src 'unsafe-inline'` のみ許容 (`<style>` ブロック 1 つ)
		// - `img-src https:` で外部画像許可 (icon / thumbnail 表示)
		// - `frame-ancestors` は config の `frameAncestors` で制御
		// - `X-Content-Type-Options: nosniff` / `Referrer-Policy: no-referrer`
		//
		// **未知クエリは無視する設計** (Misskey の `transformPlayerUrl` が `autoplay=1` /
		// `auto_play=1` を勝手に追加するため、厳密 query 検証で 400 を返さない)。`url` クエリ以外は読み捨て。
		fastify.get<{
			Querystring: { url?: string };
		}>('/embed', async (req, reply) => {
			const embedConfig = effectiveEmbedConfig;
			// `[embed].enabled = false` または embedConfig 未設定 (= library mode 直接呼び出しの誤用) なら 404
			if (embedConfig == null || !embedConfig.enabled) {
				reply.code(404);
				reply.type('text/plain; charset=utf-8');
				return 'embed disabled';
			}

			const rawUrl = req.query.url;
			if (rawUrl == null || rawUrl === '') {
				reply.code(400);
				reply.type('text/plain; charset=utf-8');
				return 'url query required';
			}

			// URL バリデーション: `https:` only (`http:` / `data:` / `javascript:` 等は弾く、SSRF / XSS 防御)
			let parsedUrl: URL;
			try {
				parsedUrl = new URL(rawUrl);
			} catch {
				reply.code(400);
				reply.type('text/plain; charset=utf-8');
				return 'invalid url';
			}
			if (parsedUrl.protocol !== 'https:') {
				reply.code(400);
				reply.type('text/plain; charset=utf-8');
				return 'https only';
			}

			// プラグイン dispatch: `test() === true` かつ `renderEmbed != null` の **最初の** プラグインを採用。
			// `embedConfig.allowedPlugins` は `options.allowedPlugins` と `renderEmbed` 実装から自動導出される
			// (fail-close: 空配列なら 1 つも対応しない)
			const plugin = builtinPlugins.find(p =>
				p.name != null
			&& embedConfig.allowedPlugins.includes(p.name)
			&& p.renderEmbed != null
			&& p.test(parsedUrl),
			);
			if (plugin?.renderEmbed == null) {
				reply.code(404);
				reply.type('text/plain; charset=utf-8');
				return 'no plugin matched';
			}

			// プラグインの renderEmbed を呼ぶ。エラーは 500 で plain text (HTML を出さない、CSP も同様)。
			const renderOpts = pickScrapingOptions(options);
			let result;
			try {
				result = await plugin.renderEmbed(parsedUrl, renderOpts);
			} catch (err) {
				req.log.error({ err: err instanceof Error ? { name: err.name, message: err.message, stack: err.stack } : { message: String(err) } }, 'embed renderEmbed failed');
				reply.code(500);
				reply.type('text/plain; charset=utf-8');
				return 'render failed';
			}

			// defense-in-depth: `<script>` 混入を構造的にブロック
			if (/<script[\s>/]/i.test(result.body)) {
				req.log.error('embed: renderEmbed returned body containing <script>, rejecting (defense-in-depth)');
				reply.code(500);
				reply.type('text/plain; charset=utf-8');
				return 'render failed';
			}

			// defense-in-depth: body サイズ cap (512 KiB)
			const EMBED_BODY_MAX_BYTES = 512 * 1024;
			const bodyBytes = Buffer.byteLength(result.body, 'utf8');
			if (bodyBytes > EMBED_BODY_MAX_BYTES) {
				req.log.error({ size: bodyBytes }, 'embed: renderEmbed body too large');
				reply.code(500);
				reply.type('text/plain; charset=utf-8');
				return 'render failed';
			}

			// CSP / セキュリティヘッダ + Cache-Control を付けて HTML を返す
			const frameAncestors = embedConfig.frameAncestors.length > 0
				? embedConfig.frameAncestors.join(' ')
				: '*'; // 空配列は防衛的に `*` に (config-loader 側でも検証されるが二重防御)
			const cspParts = [
				'default-src \'none\'',
				'img-src https:',
				'style-src \'unsafe-inline\'',
				'font-src \'none\'',
				'base-uri \'none\'',
				'form-action \'none\'',
				`frame-ancestors ${frameAncestors}`,
			];
			// **外部リソース許可 (frame-src / media-src 等)**: プラグインが `cspDirectives` を宣言した場合のみ追加。
			// ディレクティブ名は許可リスト、各 origin は origin-only https: に再検証 (CSP ヘッダインジェクション防御)。
			// dev (dev/server.ts) と共有 util。google-drive が Drive `/preview` を iframe ラップする際に使う。
			cspParts.push(...buildCspDirectiveParts(result.cspDirectives));
			reply.header('Content-Security-Policy', cspParts.join('; '));
			reply.header('X-Content-Type-Options', 'nosniff');
			reply.header('Referrer-Policy', 'no-referrer');
			reply.header('Cache-Control', 'public, max-age=600');
			reply.type('text/html; charset=utf-8');
			return result.body;
		});
	};

	// SQLite L2 永続キャッシュ（オプトイン）。未設定時は同期登録のまま node:sqlite をロードしない。
	const sqliteCachePath = options.sqliteCachePath?.trim();
	if (!sqliteCachePath) {
		try {
			setup(null);
		} catch (e) {
			done(e instanceof Error ? e : new Error(String(e)));
			return;
		}
		done();
		return;
	}
	SqliteSummaryCache.open<CacheEntry>({
		path: sqliteCachePath,
		maxEntries: options.sqliteCacheMaxEntries ?? DEFAULT_SQLITE_CACHE_MAX_ENTRIES,
	}).then(async (sqliteCache) => {
		let negativeStore: BrowserRenderNegativeStore | null = null;
		try {
			// Browser Run で救えなかったホストを再起動後も外しておく (費用の上限を守るため)。
			// L2 キャッシュを開いたあとに開くのは、L2 キャッシュがファイルの作成と WAL の設定を受け持つため
			if (options.browserRender?.enabled === true && sqliteCache.isOperational) {
				const store = await BrowserRenderNegativeStore.open(sqliteCachePath);
				negativeStore = store;
				setBrowserRenderNegativeStore(store);
				fastify.addHook('onClose', async () => {
					clearBrowserRenderNegativeStore(store);
					store.close();
				});
			}
			setup(sqliteCache);
		} catch (e) {
			if (negativeStore != null) {
				clearBrowserRenderNegativeStore(negativeStore);
				negativeStore.close();
			}
			sqliteCache.close();
			done(e instanceof Error ? e : new Error(String(e)));
			return;
		}
		done();
	}, (e: unknown) => {
		done(e instanceof Error ? e : new Error(String(e)));
	});
}
