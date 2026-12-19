import * as cheerio from 'cheerio';
import type Summary from '@/summary.js';
import { general, type GeneralScrapingOptions } from '@/general.js';
import { getJson } from '@/utils/got.js';
import { PLAYER_ALLOW_OEMBED } from '@/utils/player-allow.js';
import { StatusError } from '@/utils/status-error.js';

function parsePositiveDimension(primary: string | undefined, fallback: unknown): number | null {
	if (primary !== undefined && primary !== '') {
		const trimmed = primary.trim();
		// パーセンテージ指定 (例: Spotify の width="100%") は固定高さモードにするため意図的に null
		if (trimmed.endsWith('%')) return null;
		const numericStr = trimmed.endsWith('px') ? trimmed.slice(0, -2).trim() : trimmed;
		const n = Number(numericStr);
		if (Number.isFinite(n) && n > 0) return n;
	}
	if (typeof fallback === 'number' && Number.isFinite(fallback) && fallback > 0) {
		return fallback;
	}
	if (typeof fallback === 'string' && fallback !== '') {
		const trimmed = fallback.trim();
		if (trimmed.endsWith('%')) return null;
		const numericStr = trimmed.endsWith('px') ? trimmed.slice(0, -2).trim() : trimmed;
		const n = Number(numericStr);
		if (Number.isFinite(n) && n > 0) return n;
	}
	return null;
}

function asNonEmptyString(value: unknown): string | null {
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

function asHttpUrlString(value: unknown): string | null {
	const candidate = asNonEmptyString(value);
	if (candidate === null) return null;
	try {
		const parsed = new URL(candidate);
		if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
		return candidate;
	} catch {
		return null;
	}
}

export interface OEmbedSummaryOptions {
	requiredType?: 'video' | 'rich' | 'photo' | string;
	icon: string;
	defaultSitename: string;
	useProviderName?: boolean;
	allowPlayer?: boolean;
	allowedIframeHosts?: readonly string[];
}

export interface OEmbedProviderSpec {
	name: string;
	hosts: readonly (string | RegExp)[];
	pathPattern: RegExp;
	endpoint: string;
	icon: string;
	defaultSitename: string;
	requiredType?: 'video' | 'rich' | 'photo';
	useProviderName?: boolean;
	allowPlayer?: boolean;
	allowedIframeHosts?: readonly string[];
	skipRedirectResolution?: boolean;
}

export interface OEmbedPlugin {
	name: string;
	test: (url: URL) => boolean;
	summarize: (url: URL, opts?: GeneralScrapingOptions) => Promise<Summary | null>;
	buildSummaryFromOEmbed: (oEmbed: unknown) => Summary | null;
	skipRedirectResolution?: true;
}

/**
 * oEmbed JSON レスポンス（YouTube / Spotify / Vimeo 等）から共通ロジックで `Summary` を組み立てる。
 * - `allowPlayer !== false`: 単一 `<iframe>` の `https:` `src` を検証（`allowedIframeHosts` 指定時はホスト完全一致も必須）
 * - `allowPlayer === false`: `blockquote + script` 型や `photo` 型向けに `o.html` を解析せずカード用 `Summary` を返す
 * - `type === 'photo'` では高解像度の `o.url` が有効な http(s) URL なら `thumbnail_url` より優先する
 * - `width`/`height` は 0 以下や `"152px"` / `"100%"` を適切に扱い、数値の `o.width`/`o.height` へフォールバック
 */
export function buildSummaryFromOEmbedResponse(
	oEmbed: unknown,
	opts: OEmbedSummaryOptions,
): Summary | null {
	if (typeof oEmbed !== 'object' || oEmbed === null) return null;
	const o = oEmbed as Record<string, unknown>;
	if (opts.requiredType !== undefined && o.type !== opts.requiredType) return null;

	const title = asNonEmptyString(o.title);
	const thumbnail = (o.type === 'photo' ? asHttpUrlString(o.url) : null) ?? asHttpUrlString(o.thumbnail_url);
	const sitename = (opts.useProviderName ? asNonEmptyString(o.provider_name) : null) ?? opts.defaultSitename;

	if (opts.allowPlayer === false) {
		if (title === null && thumbnail === null) return null;
		const description = asNonEmptyString(o.author_name);
		return {
			title,
			icon: opts.icon,
			description,
			thumbnail,
			player: {
				url: null,
				width: null,
				height: null,
				allow: [],
			},
			sitename,
			activityPub: null,
			fediverseCreator: null,
		};
	}

	if (typeof o.html !== 'string') return null;

	const $ = cheerio.load(o.html);
	const iframe = $('iframe');
	if (iframe.length !== 1) return null;
	const playerUrlRaw = iframe.attr('src');
	if (typeof playerUrlRaw !== 'string') return null;

	let parsedPlayerUrl: URL;
	try {
		parsedPlayerUrl = new URL(playerUrlRaw);
		if (parsedPlayerUrl.protocol !== 'https:') return null;
	} catch {
		return null;
	}

	if (parsedPlayerUrl.username !== '' || parsedPlayerUrl.password !== '' || parsedPlayerUrl.port !== '') {
		return null;
	}

	if (opts.allowedIframeHosts !== undefined) {
		const allowed = new Set(opts.allowedIframeHosts.map(h => h.toLowerCase()));
		if (!allowed.has(parsedPlayerUrl.hostname.toLowerCase())) {
			return null;
		}
	}

	const width = parsePositiveDimension(iframe.attr('width'), o.width);
	const height = parsePositiveDimension(iframe.attr('height'), o.height);

	return {
		title,
		icon: opts.icon,
		description: null,
		thumbnail,
		player: {
			url: parsedPlayerUrl.href,
			width,
			height,
			allow: [...PLAYER_ALLOW_OEMBED],
		},
		sitename,
		activityPub: null,
		fediverseCreator: null,
	};
}

/**
 * 固定 oEmbed エンドポイント URL に `url` クエリを安全に付与する。
 * 既存の `?format=json` 等のクエリパラメータは保持される。
 */
export function buildOEmbedEndpointUrl(endpoint: string, targetUrl: URL): string {
	const u = new URL(endpoint);
	u.searchParams.set('url', targetUrl.href);
	return u.href;
}

function isPrivateIpError(err: unknown): boolean {
	if (err instanceof StatusError && (err.statusMessage === 'Private IP Rejected' || err.statusMessage === 'Invalid IP')) {
		return true;
	}
	return err instanceof Error && /Private IP rejected|Invalid IP/i.test(err.message);
}

/**
 * 宣言的な `OEmbedProviderSpec` から oEmbed 直叩き型プラグインを生成する。
 * セキュリティ境界として、初期化時に `endpoint` が `https:` であること、および
 * iframe 許可プロバイダでは `allowedIframeHosts` が非空であることを fail-fast 検証する。
 */
export function createOEmbedPlugin(spec: OEmbedProviderSpec): OEmbedPlugin {
	let parsedEndpoint: URL;
	try {
		parsedEndpoint = new URL(spec.endpoint);
	} catch {
		throw new Error(`Invalid oEmbed endpoint for plugin "${spec.name}": ${spec.endpoint}`);
	}
	if (parsedEndpoint.protocol !== 'https:') {
		throw new Error(`oEmbed endpoint must use https: for plugin "${spec.name}": ${spec.endpoint}`);
	}

	const allowPlayer = spec.allowPlayer ?? true;
	if (allowPlayer && (spec.allowedIframeHosts === undefined || spec.allowedIframeHosts.length === 0)) {
		throw new Error(`allowedIframeHosts must be non-empty when allowPlayer is enabled for plugin "${spec.name}"`);
	}

	const lowerHosts = new Set<string>();
	const hostPatterns: RegExp[] = [];
	for (const h of spec.hosts) {
		if (typeof h === 'string') {
			lowerHosts.add(h.toLowerCase());
		} else {
			hostPatterns.push(h);
		}
	}

	const test = (url: URL): boolean => {
		if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
		const hostname = url.hostname.toLowerCase();
		const hostMatched = lowerHosts.has(hostname) || hostPatterns.some(re => re.test(hostname));
		if (!hostMatched) return false;
		return spec.pathPattern.test(url.pathname);
	};

	const buildSummaryFromOEmbed = (oEmbed: unknown): Summary | null => {
		return buildSummaryFromOEmbedResponse(oEmbed, {
			requiredType: spec.requiredType,
			icon: spec.icon,
			defaultSitename: spec.defaultSitename,
			useProviderName: spec.useProviderName,
			allowPlayer,
			allowedIframeHosts: allowPlayer ? spec.allowedIframeHosts : undefined,
		});
	};

	const summarize = async (url: URL, opts?: GeneralScrapingOptions): Promise<Summary | null> => {
		const oEmbedUrl = buildOEmbedEndpointUrl(spec.endpoint, url);
		try {
			const oEmbed = await getJson(oEmbedUrl, undefined, opts);
			const summary = buildSummaryFromOEmbed(oEmbed);
			if (summary != null) {
				return summary;
			}
		} catch (e) {
			if (isPrivateIpError(e)) {
				throw e;
			}
		}
		return await general(url, opts);
	};

	if (spec.skipRedirectResolution === true) {
		return {
			name: spec.name,
			test,
			summarize,
			buildSummaryFromOEmbed,
			skipRedirectResolution: true,
		};
	}

	return {
		name: spec.name,
		test,
		summarize,
		buildSummaryFromOEmbed,
	};
}
