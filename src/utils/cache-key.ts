/**
 * 広告・計測用の汎用トラッキングクエリパラメータ（大小文字非区別）。
 * コンテンツ識別子になり得ないものに厳格に絞る。
 */
const GLOBAL_TRACKING_PARAMS: ReadonlySet<string> = new Set([
	'fbclid',
	'gclid',
	'dclid',
	'gbraid',
	'wbraid',
	'yclid',
	'msclkid',
	'mc_cid',
	'mc_eid',
	'igshid',
	'_hsenc',
	'_hsmi',
]);

type HostScopedRule = {
	hostPattern: RegExp;
	params: ReadonlySet<string>;
};

/**
 * 汎用サイトでは意味のある識別子になり得るため、対象ホストに限定して除外する共有パラメータ。
 */
const HOST_SCOPED_TRACKING_RULES: readonly HostScopedRule[] = [
	{
		hostPattern: /^(?:(?:www|m)\.)?youtube\.com$/i,
		params: new Set(['si', 'feature', 'pp']),
	},
	{
		hostPattern: /^youtu\.be$/i,
		params: new Set(['si', 'feature', 'pp']),
	},
	{
		hostPattern: /^open\.spotify\.com$/i,
		params: new Set(['si', 'feature', 'pp']),
	},
	{
		hostPattern: /^(?:(?:www|mobile)\.)?(?:twitter|x)\.com$/i,
		params: new Set(['s', 't', 'ref_src', 'ref_url']),
	},
	{
		hostPattern: /^(?:www\.)?shazam\.com$/i,
		params: new Set(['referrer']),
	},
];

function isTrackingParam(hostname: string, paramName: string): boolean {
	const lower = paramName.toLowerCase();
	if (lower.startsWith('utm_') || GLOBAL_TRACKING_PARAMS.has(lower)) {
		return true;
	}
	for (const rule of HOST_SCOPED_TRACKING_RULES) {
		if (rule.hostPattern.test(hostname) && rule.params.has(lower)) {
			return true;
		}
	}
	return false;
}

function deleteTrackingParams(url: URL): boolean {
	let removed = false;
	// 削除中に searchParams を直接イテレートしないようキーを先に複製する
	for (const key of [...url.searchParams.keys()]) {
		if (isTrackingParam(url.hostname, key)) {
			url.searchParams.delete(key);
			removed = true;
		}
	}
	return removed;
}

function decodeQueryKey(rawKey: string): string {
	const withSpaces = rawKey.replace(/\+/g, ' ');
	try {
		return decodeURIComponent(withSpaces);
	} catch {
		return rawKey;
	}
}

/**
 * URL からトラッキングクエリパラメータのみを除去する。
 * `URLSearchParams` で再シリアライズすると残りのパラメータの表記まで変わってしまうため、
 * 生のクエリ文字列を `&` で分割して非該当要素をそのまま連結し、`#hash` も維持する。
 * 1 件も該当しなければ元文字列をそのまま返す。
 */
export function stripTrackingParams(rawUrl: string): string {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		return rawUrl;
	}
	if (!parsed.search) {
		return rawUrl;
	}
	const hashIndex = rawUrl.indexOf('#');
	const beforeHash = hashIndex === -1 ? rawUrl : rawUrl.slice(0, hashIndex);
	const hash = hashIndex === -1 ? '' : rawUrl.slice(hashIndex);
	const queryIndex = beforeHash.indexOf('?');
	if (queryIndex === -1) {
		return rawUrl;
	}
	const base = beforeHash.slice(0, queryIndex);
	const rawQuery = beforeHash.slice(queryIndex + 1);
	const kept: string[] = [];
	let removed = false;
	for (const part of rawQuery.split('&')) {
		if (part === '') {
			continue;
		}
		const eqIndex = part.indexOf('=');
		const rawKey = eqIndex === -1 ? part : part.slice(0, eqIndex);
		if (isTrackingParam(parsed.hostname, decodeQueryKey(rawKey))) {
			removed = true;
		} else {
			kept.push(part);
		}
	}
	if (!removed) {
		return rawUrl;
	}
	return kept.length > 0
		? `${base}?${kept.join('&')}${hash}`
		: `${base}${hash}`;
}

function normalizeParsedUrlForCacheKey(parsed: URL): string {
	parsed.hash = '';
	deleteTrackingParams(parsed);
	parsed.searchParams.sort();
	return parsed.href;
}

/**
 * キャッシュキー生成用に URL を正規化する。
 * フラグメント除去・トラッキングパラメータ除外・残クエリのキーソートを行う。
 * `URLSearchParams.sort()` により `?flag` と `?flag=`、`+` と `%20` は同一キーとして扱う。
 * 不正 URL は throw せずそのまま返す。
 */
export function normalizeUrlForCacheKey(rawUrl: string): string {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		return rawUrl;
	}
	return normalizeParsedUrlForCacheKey(parsed);
}

/**
 * Fastify モードの LRU キャッシュ / in-flight dedup 共通キーを生成する。
 * 区切りに NULL byte (`\0`) を使い、`lang` との衝突を防ぐ。
 * 不正 URL は LRU / dedup をスキップして `summaly()` に委ねるため `null` を返す。
 */
export function buildCacheKey(rawUrl: string, lang?: string): string | null {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		return null;
	}
	return `${normalizeParsedUrlForCacheKey(parsed)}\0${lang ?? ''}`;
}
