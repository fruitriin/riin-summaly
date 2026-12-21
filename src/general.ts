import { decode as decodeHtml } from 'html-entities';
import * as cheerio from 'cheerio';
import type { default as Summary, Player } from '@/summary.js';
import { clip } from '@/utils/clip.js';
import { cleanupTitle } from '@/utils/cleanup-title.js';

import { get, head, isExternalAgentSet, scpaping } from '@/utils/got.js';
import { getCachedIcon, isTransientIconError, type IconFetchResult } from '@/utils/icon-cache.js';
import { PDF_ICON_DATA_URL } from '@/utils/pdf-icon.js';
import { PLAYER_ALLOW_OEMBED } from '@/utils/player-allow.js';
import { extractJsonLdFallback, type JsonLdFallback } from '@/utils/json-ld.js';

/**
 * HTML 属性値由来の URL を安全に絶対 URL へ解決する。
 * `og:image` 等に `https://` だけのような壊れた値を入れているサイトが実在し、
 * 無防備な `new URL()` は TypeError → 500 になるため throw せず null を返す (phase19.2)。
 */
function tryResolveUrl(href: string, base?: string): string | null {
	try {
		return new URL(href, base).href;
	} catch {
		return null;
	}
}

const OEMBED_IGNORED_PERMISSIONS: ReadonlySet<string> = new Set([
	'gyroscope',
	'accelerometer',
]);
const OEMBED_SAFE_PERMISSIONS: ReadonlySet<string> = new Set(PLAYER_ALLOW_OEMBED);

/**
 * Contains only the html snippet for a sanitized iframe as the thumbnail is
 * mostly covered in OpenGraph instead.
 *
 * Width should always be 100%.
 */
async function getOEmbedPlayer(
	oEmbedHref: string | undefined,
	pageUrl: string,
	opts?: Pick<GeneralScrapingOptions, 'userAgent' | 'pinnedUserAgent' | 'responseTimeout' | 'operationTimeout'>,
): Promise<Player | null> {
	if (!oEmbedHref) {
		return null;
	}

	const oEmbedUrl = (() => {
		try {
			return new URL(oEmbedHref, pageUrl);
		} catch { return null; }
	})();
	if (!oEmbedUrl) {
		return null;
	}

	const oEmbed = await get(oEmbedUrl.href, opts).catch(() => null);
	if (!oEmbed) {
		return null;
	}

	const body = (() => {
		try {
			return JSON.parse(oEmbed);
		} catch { /* empty */ }
	})();

	// `html` は仕様上必須だが、fixupx.com 等 `html` を持たない oEmbed JSON を返す実装が実在する。
	// 型ガードなしで `.startsWith()` を呼ぶと TypeError → 500 になる (phase19.2)。
	if (!body || body.version !== '1.0' || !['rich', 'video'].includes(body.type) || typeof body.html !== 'string') {
		// Not a well formed rich oEmbed
		return null;
	}

	if (!body.html.startsWith('<iframe ') || !body.html.endsWith('</iframe>')) {
		// It includes something else than an iframe
		return null;
	}

	const oEmbedHtml = cheerio.load(body.html);
	const iframe = oEmbedHtml('iframe');

	if (iframe.length !== 1) {
		// Somehow we either have multiple iframes or none
		return null;
	}

	if (iframe.parents().length !== 2) {
		// Should only have the body and html elements as the parents
		return null;
	}

	const url = iframe.attr('src');
	if (!url) {
		// No src?
		return null;
	}

	try {
		if ((new URL(url)).protocol !== 'https:') {
			// Allow only HTTPS for best security
			return null;
		}
	} catch {
		return null;
	}

	// Height is the most important, width is okay to be null. The implementer
	// should choose fixed height instead of fixed aspect ratio if width is null.
	//
	// For example, Spotify's embed page does not strictly follow aspect ratio
	// and thus keeping the height is better than keeping the aspect ratio.
	//
	// Spotify gives `width: 100%, height: 152px` for iframe while `width: 456,
	// height: 152` for oEmbed data, and we treat any percentages as null here.
	let width: number | null = Number(iframe.attr('width') ?? body.width);
	if (Number.isNaN(width)) {
		width = null;
	}
	const height = Math.min(Number(iframe.attr('height') ?? body.height), 1024);
	if (Number.isNaN(height)) {
		// No proper height info
		return null;
	}

	const allowedPermissions =
		(iframe.attr('allow') ?? '').split(/\s*;\s*/g)
			.filter(s => s)
			.filter(s => !OEMBED_IGNORED_PERMISSIONS.has(s));
	if (iframe.attr('allowfullscreen') === '') {
		allowedPermissions.push('fullscreen');
	}
	if (allowedPermissions.some(allow => !OEMBED_SAFE_PERMISSIONS.has(allow))) {
		// This iframe is probably too powerful to be embedded
		return null;
	}

	return {
		url,
		width,
		height,
		allow: allowedPermissions,
	};
}

/**
 * favicon を thumbnail に流用してよいか判定する (favicon fallback の補強)。
 *
 * Misskey 等の preview UI は `<img>` タグで thumbnail を表示するため、`.ico` / `.cur` のような
 * `<img>` で描画できない形式を渡すと broken image アイコンになる。content-type を優先し、
 * content-type 不明なら拡張子で判定する。
 *
 * 判定ルール:
 * - content-type あり → `image/x-icon` / `image/vnd.microsoft.icon` を除外、それ以外の `image/*` を許可
 *   - `image/*` 以外 (HTML が誤って返るサイト等) は除外
 * - content-type 無し → 拡張子で判定 (`.ico` / `.cur` は除外、その他は許可)
 *
 * テスト容易性のため export。
 */
export function isThumbnailableIcon(icon: { href: string; contentType: string | undefined }): boolean {
	if (icon.contentType != null) {
		const ct = icon.contentType.toLowerCase().split(';')[0].trim();
		if (ct === 'image/x-icon' || ct === 'image/vnd.microsoft.icon') return false;
		return ct.startsWith('image/');
	}
	const lower = icon.href.toLowerCase();
	// クエリ / フラグメント前の拡張子だけを見る (例: `/favicon.ico?v=2` も `.ico` 判定)
	const pathOnly = lower.split('?')[0].split('#')[0];
	if (pathOnly.endsWith('.ico') || pathOnly.endsWith('.cur')) return false;
	return true;
}

export type GeneralScrapingOptions = {
	lang?: string | null;

	/**
	 * 元のホストへの補助の要求 (favicon の HEAD・oEmbed の取得) を送らない。
	 * Browser Run が返した head を、元のホストが弾いている前提で解析するときに使う。favicon は宣言されたものだけを未検証で使う
	 * @internal
	 */
	skipOriginAuxRequests?: boolean;
	userAgent?: string;

	/**
	 * サイトの都合で **どの経路でも必ず送る UA** (phase20.5)。プラグインが指定する。
	 *
	 * `userAgent` は運用者の名乗りで、bot block を避けるために `fallback_ua` 経路が
	 * `fallbackUserAgent` へ差し替えてよい。一方、SNS bot の UA でないと 200 で別のページ
	 * (年齢ゲート / 無関係な曲 / bot challenge) を返すサイトでは、差し替えられると間違ったページが
	 * hedged race に勝ってしまう。`pinnedUserAgent` を指定すると:
	 *
	 * - `default` / `proxy` / `curl_cffi` の各経路はこの UA で送る (`userAgent` より優先)
	 * - `fallback_ua` 経路は UA を差し替える意味がないのでゲート不通過 (= 発火しない) にする
	 *
	 * 経路の選択そのものは引き続き経路学習キャッシュと hedged race が行う。
	 */
	pinnedUserAgent?: string;
	followRedirects?: boolean;
	responseTimeout?: number;
	operationTimeout?: number;
	contentLengthLimit?: number;
	contentLengthRequired?: boolean;
	/**
	 * Range リクエストで先頭領域だけを取得する。サーバが Range 未対応の場合は通常の GET 同等の挙動。
	 * 帯域節約用途（高頻度プレビューや大型 HTML サイト）。
	 */
	useRange?: boolean;

	/**
	 * PDF レスポンス対応を有効化する（オプトイン）。
	 * 詳細は SummalyOptions.enablePdf を参照。
	 */
	enablePdf?: boolean;

	/**
	 * `fallback_ua` 経路で送信するフォールバック UA。
	 * `undefined` または空文字列なら `fallback_ua` 経路は無効。詳細は SummalyOptions.fallbackUserAgent。
	 */
	fallbackUserAgent?: string;

	/**
	 * @deprecated hedged race (phase18) 移行後は未使用（後方互換のため型のみ残置）。
	 */
	fallbackRetryCategories?: import('@/utils/parse-failure-log.js').SummalyErrorCategory[];

	/**
	 * Outbound proxy 経路 (`proxy`) の設定。Cloudflare Workers 経由で IP レピュテーション遮断を迂回する。
	 * `undefined` または `enabled === false` なら無効。
	 */
	proxyFallback?: import('@/utils/proxy-fallback.js').ProxyFallbackConfig;

	/**
	 * curl_cffi (libcurl-impersonate) 経路 (`curl_cffi`) の設定。
	 * Python CLI (`tools/curl-cffi-fetcher/`) を spawn して Chrome TLS フィンガープリントを偽装する。
	 * `undefined` または `enabled === false` なら無効。
	 */
	curlCffiFallback?: import('@/utils/curl-cffi-fetch.js').CurlCffiFallbackConfig;

	/**
	 * 自宅回線リレー経路 (`home_relay`) の設定。
	 * `undefined` または `enabled === false` なら無効。
	 */
	homeRelay?: import('@/utils/home-relay.js').HomeRelayConfig;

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
	 * 経路学習キャッシュの記録 context を伝達する mutable side-channel。
	 * `summaly()` が `{}` を渡し、`scpaping()` が読み書きする。`summaly()` が Summary 確定後に
	 * 値を読んで `cache.recordSuccess` / `recordFailure` を呼ぶ。
	 * library 利用者は触らない (型シグネチャ上は optional だが運用上は内部専用)。
	 */
	_cacheRecording?: import('@/utils/domain-strategy-cache.js').CacheRecordingState;

	/**
	 * @internal
	 * Fastify モードの `[embed].publicUrl` を反映した embed エンドポイントのベース URL。
	 * `SummalyOptions.embedBaseUrl` を `summaly()` レイヤから
	 * プラグインの `summarize()` に透過伝搬するための internal フィールド。
	 * `syosetu` のような renderEmbed 対応プラグインが `Summary.player.url` を組み立てるのに使う。
	 * library mode では SummalyOptions に embedBaseUrl を直接渡せばこのフィールドに反映される。
	 */
	_embedBaseUrl?: string;
};

export async function general(_url: URL | string, opts?: GeneralScrapingOptions): Promise<Summary | null> {
	let lang = opts?.lang;
	if (lang && !lang.match(/^[\w-]+(\s*,\s*[\w-]+)*$/)) lang = null;

	const url = typeof _url === 'string' ? new URL(_url) : _url;

	// **`{ ...opts, lang, followRedirects }` spread パターン**: `GeneralScrapingOptions` 拡張時の
	// 伝搬漏れを構造的に防ぐため、明示列挙ではなく spread で全フィールドを伝搬する。
	//
	// 個別の上書き:
	// - `lang`: regex 検証後の値で上書き (string|null|undefined → string|undefined に正規化)
	// - `followRedirects: undefined`: scpaping には伝播させない。summaly レイヤの初期 HEAD 解決
	//   オプションであって、scrape 中のリダイレクト追跡を無効化するためのものではない。型上は
	//   `GeneralScrapingOptions` に含まれるが、現状すべての呼出経路で undefined になっている
	//   (`src/index.ts` の `scrapingOptions` 構築で除外)。spread 経由で将来別の呼出経路が
	//   `followRedirects: false` を渡したときに redirect 中間レスポンスが typeFilter で reject
	//   される bug が再発しないよう、明示 override で構造的に防衛する。
	const res = await scpaping(url.href, {
		...opts,
		lang: lang || undefined,
		followRedirects: undefined,
	});

	if (res.pdf != null) {
		return buildPdfSummary(url, res.pdf);
	}

	return await parseGeneral(url, res, opts);
}

/**
 * PDF レスポンス専用の Summary を組み立てる。タイトルが取れなければホスト名で代用、
 * アイコンは固定の PDF アイコン (data URI)。
 */
function buildPdfSummary(url: URL, pdf: { title?: string }): Summary {
	const title = (pdf.title != null && pdf.title.trim().length > 0)
		? pdf.title.trim()
		: url.hostname;
	return {
		title,
		icon: PDF_ICON_DATA_URL,
		description: null,
		thumbnail: null,
		sitename: url.hostname,
		player: { url: null, width: null, height: null, allow: [] },
		activityPub: null,
		fediverseCreator: null,
	};
}

function headerEqualValueContains(search: string, headerValue: string | string[] | undefined) {
	if (!headerValue) {
		return false;
	}

	if (Array.isArray(headerValue)) {
		return headerValue.some(value => value.toLowerCase() === search.toLowerCase());
	}

	return headerValue.toLowerCase() === search.toLowerCase();
}

export async function parseGeneral(
	_url: URL | string,
	res: Awaited<ReturnType<typeof scpaping>>,
	opts?: GeneralScrapingOptions,
): Promise<Summary | null> {
	const url = typeof _url === 'string' ? new URL(_url) : _url;
	const $ = res.$;

	// <meta> と <link> を 1 パスで収集し、約 30 回の重複 DOM 走査を削減する。
	// cheerio の `$('meta[key="val"]').attr('content')` と同一セマンティクス（最初に現れた要素の属性値）を保つ。
	const metaByProperty = new Map<string, string | undefined>();
	const metaByName = new Map<string, string | undefined>();
	$('meta').each((_, el) => {
		const attribs = el.attribs;
		const prop = attribs.property;
		if (prop && !metaByProperty.has(prop)) {
			metaByProperty.set(prop, attribs.content);
		}
		const name = attribs.name;
		if (name && !metaByName.has(name)) {
			metaByName.set(name, attribs.content);
		}
	});

	const linkByRel = new Map<string, string | undefined>();
	let activityPubHref: string | undefined;
	let oEmbedHref: string | undefined;
	$('link').each((_, el) => {
		const attribs = el.attribs;
		// HTML の `rel` / `type` 属性は css-select 準拠で大小文字を区別せずに一致させる
		const rel = attribs.rel ? attribs.rel.toLowerCase() : undefined;
		const type = attribs.type ? attribs.type.toLowerCase() : undefined;
		if (rel && !linkByRel.has(rel)) {
			linkByRel.set(rel, attribs.href);
		}
		if (activityPubHref === undefined && rel === 'alternate' && type === 'application/activity+json') {
			activityPubHref = attribs.href;
		}
		if (oEmbedHref === undefined && type === 'application/json+oembed') {
			oEmbedHref = attribs.href;
		}
	});

	// OGP 完備時は JSON-LD パースを一切走らせないよう遅延メモ化する
	let jsonLdCache: JsonLdFallback | undefined;
	const getJsonLd = (): JsonLdFallback => {
		if (jsonLdCache === undefined) {
			jsonLdCache = extractJsonLdFallback($);
		}
		return jsonLdCache;
	};

	const twitterCard =
		metaByName.get('twitter:card') ||
		metaByProperty.get('twitter:card');

	const explicitTitle =
		metaByProperty.get('og:title') ||
		metaByName.get('twitter:title') ||
		metaByProperty.get('twitter:title');
	const hasExplicitTitle = Boolean(explicitTitle);

	// `head > title` で head の正規タイトル要素だけに限定する（SVG 内 `<title>` の混入を防止）。
	let title: string | null | undefined =
		explicitTitle ||
		$('head > title').first().text();

	// eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
	if (title === undefined || title === null) {
		return null;
	}

	title = clip(decodeHtml(title), 100);

	// thumbnail 優先順位: og:image → twitter:image → image_src → JSON-LD → apple-touch-icon → favicon
	const primaryImageRaw =
		metaByProperty.get('og:image') ||
		metaByName.get('twitter:image') ||
		metaByProperty.get('twitter:image') ||
		linkByRel.get('image_src');
	let image: string | null = primaryImageRaw ? tryResolveUrl(primaryImageRaw, url.href) : null;
	if (image == null) {
		const jsonLdThumb = getJsonLd().thumbnail;
		if (jsonLdThumb) {
			const resolved = tryResolveUrl(jsonLdThumb, url.href);
			// 敵対的 JSON-LD の javascript:/data: 等が apple-touch-icon / favicon を潰さないよう http(s) のみ採用
			if (resolved != null && (resolved.startsWith('https://') || resolved.startsWith('http://'))) {
				image = resolved;
			}
		}
	}
	if (image == null) {
		const touchIconRaw =
			linkByRel.get('apple-touch-icon') ||
			linkByRel.get('apple-touch-icon image_src');
		image = touchIconRaw ? tryResolveUrl(touchIconRaw, url.href) : null;
	}

	const playerUrl =
		(twitterCard !== 'summary_large_image' && metaByName.get('twitter:player')) ||
		(twitterCard !== 'summary_large_image' && metaByProperty.get('twitter:player')) ||
		metaByProperty.get('og:video') ||
		metaByProperty.get('og:video:secure_url') ||
		metaByProperty.get('og:video:url');

	const playerWidth = parseInt(
		metaByName.get('twitter:player:width') ||
		metaByProperty.get('twitter:player:width') ||
		metaByProperty.get('og:video:width') ||
		'', 10);

	const playerHeight = parseInt(
		metaByName.get('twitter:player:height') ||
		metaByProperty.get('twitter:player:height') ||
		metaByProperty.get('og:video:height') ||
		'', 10);

	let description: string | null | undefined =
		metaByProperty.get('og:description') ||
		metaByName.get('twitter:description') ||
		metaByProperty.get('twitter:description') ||
		metaByName.get('description') ||
		getJsonLd().description;

	description = description
		? clip(decodeHtml(description), 300)
		: null;

	if (title === description) {
		description = null;
	}

	const siteName = decodeHtml(
		metaByProperty.get('og:site_name') ||
		metaByName.get('application-name') ||
		getJsonLd().sitename ||
		url.host,
	);

	const favicon =
		linkByRel.get('shortcut icon') ||
		linkByRel.get('icon') ||
		'/favicon.ico';

	const activityPub = activityPubHref || null;

	const fediverseCreator: string | null =
		metaByName.get('fediverse:creator') || null;

	// https://developer.mixi.co.jp/connect/mixi_plugin/mixi_check/spec_mixi_check/#toc-18-
	const ratingMeta = metaByName.get('rating');
	const sensitive =
		metaByProperty.get('mixi:content-rating') === '1' ||
		headerEqualValueContains('adult', res.response.headers.rating) ||
		headerEqualValueContains('RTA-5042-1996-1400-1577-RTA', res.response.headers.rating) ||
		ratingMeta === 'adult' ||
		ratingMeta?.toUpperCase() === 'RTA-5042-1996-1400-1577-RTA';

	const auxReqOpts = opts != null
		? {
			userAgent: opts.userAgent,
			pinnedUserAgent: opts.pinnedUserAgent,
			responseTimeout: opts.responseTimeout,
			operationTimeout: opts.operationTimeout,
		}
		: undefined;

	const skipAux = opts?.skipOriginAuxRequests === true;
	const getIcon = async (): Promise<{ href: string; contentType: string | undefined } | null> => {
		const target = tryResolveUrl(favicon, url.href);
		if (target == null) {
			return null;
		}
		if (skipAux) {
			const declared = linkByRel.get('shortcut icon') || linkByRel.get('icon');
			return declared ? { href: target, contentType: undefined } : null;
		}
		const fetchIcon = async (): Promise<IconFetchResult> => {
			try {
				const res = await head(target, auxReqOpts);
				const ct = res.headers['content-type'];
				return {
					value: {
						href: target,
						contentType: typeof ct === 'string' ? ct : undefined,
					},
				};
			} catch (e) {
				return { value: null, transient: isTransientIconError(e) };
			}
		};
		// 外部 agent 設定時は SSRF 境界が変わるため favicon キャッシュを完全にバイパスする
		if (isExternalAgentSet()) {
			return (await fetchIcon()).value;
		}
		return await getCachedIcon(target, fetchIcon);
	};

	const [icon, oEmbed] = await Promise.all([
		getIcon(),
		skipAux ? Promise.resolve(null) : getOEmbedPlayer(oEmbedHref, url.href, auxReqOpts),
	]);

	// Clean up the title
	title = cleanupTitle(title, siteName);

	// og:title / twitter:title 不在かつ `<title>` がサイト名のみ・空・ホスト名のときだけ JSON-LD で救済
	if (!hasExplicitTitle) {
		const normalizedTitle = title.trim().toLowerCase();
		const shouldRescueTitle =
			normalizedTitle === '' ||
			normalizedTitle === siteName.trim().toLowerCase() ||
			normalizedTitle === url.host.toLowerCase();
		if (shouldRescueTitle) {
			const jsonLdTitle = getJsonLd().title;
			if (jsonLdTitle) {
				const rescued = cleanupTitle(clip(decodeHtml(jsonLdTitle), 100), siteName);
				if (rescued !== '') {
					title = rescued;
					if (title === description) {
						description = null;
					}
				}
			}
		}
	}

	if (title === '') {
		title = siteName;
	}

	// OG/Twitter Card/image_src/apple-touch-icon が全部無い場合、HEAD 検証済みの favicon を
	// thumbnail フォールバックとして採用する。
	// 「タイトルだけのスカスカプレビュー」を「サイトアイコン入りの最低限の見た目」に格上げ。
	// favicon が HEAD 失敗 (`icon === null`) ならフォールバックも発動しない。
	//
	// **`.ico` / `.cur` の除外**: `<img>` で表示できない
	// 画像形式 (主に Windows .ico) を thumbnail に流用すると Misskey 等の preview UI で broken
	// image になる。content-type / 拡張子の双方で判定し、表示不能形式は thumbnail から除外。
	// icon フィールド自体には残す (サイトアイコン表示は ico 対応の経路もあるため互換性維持)。
	const thumbnail = image ?? (icon != null && isThumbnailableIcon(icon) ? icon.href : null);

	return {
		title: title || null,
		icon: icon?.href || null,
		description: description || null,
		thumbnail,
		player: oEmbed ?? {
			url: playerUrl || null,
			width: Number.isNaN(playerWidth) ? null : playerWidth,
			height: Number.isNaN(playerHeight) ? null : playerHeight,
			allow: ['autoplay', 'encrypted-media', 'fullscreen'],
		},
		sitename: siteName || null,
		sensitive,
		activityPub,
		fediverseCreator,
	};
}
