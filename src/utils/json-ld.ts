import type * as cheerio from 'cheerio';

const MAX_JSON_LD_SCRIPTS = 10;
const MAX_JSON_LD_SCRIPT_BYTES = 256 * 1024;
const MAX_JSON_LD_DEPTH = 4;
const MAX_JSON_LD_NODES = 64;

const TIER1_TYPES: ReadonlySet<string> = new Set([
	'Article',
	'NewsArticle',
	'BlogPosting',
	'TechArticle',
	'ScholarlyArticle',
	'Report',
	'SocialMediaPosting',
	'Product',
	'VideoObject',
	'Recipe',
	'Event',
	'Movie',
	'Book',
	'MusicRecording',
	'MusicAlbum',
	'PodcastEpisode',
	'SoftwareApplication',
	'Course',
	'JobPosting',
	'HowTo',
	'FAQPage',
	'QAPage',
	'CreativeWork',
]);

const TIER2_TYPES: ReadonlySet<string> = new Set([
	'WebPage',
	'ItemPage',
	'ProfilePage',
	'CollectionPage',
	'AboutPage',
	'ContactPage',
	'SearchResultsPage',
]);

export type JsonLdFallback = {
	title?: string;
	description?: string;
	thumbnail?: string;
	sitename?: string;
};

/**
 * JSON 文字列リテラル内部の未エスケープ制御文字 (U+0000-U+001F) だけをエスケープする。
 * 文字列外の構造的な改行・タブ（整形済み JSON-LD の空白）を壊さないようにスキャンする。
 */
export function escapeControlCharsInJsonStrings(raw: string): string {
	let out = '';
	let inString = false;
	let escaped = false;
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i];
		if (inString) {
			if (escaped) {
				out += ch;
				escaped = false;
				continue;
			}
			if (ch === '\\') {
				out += ch;
				escaped = true;
				continue;
			}
			if (ch === '"') {
				out += ch;
				inString = false;
				continue;
			}
			const code = raw.charCodeAt(i);
			if (code <= 0x1f) {
				out += `\\u${code.toString(16).padStart(4, '0')}`;
				continue;
			}
			out += ch;
		} else {
			if (ch === '"') inString = true;
			out += ch;
		}
	}
	return out;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
	if (typeof value !== 'string') return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * `https://schema.org/Article` や `schema:Product` のような接頭辞を取り除き、型名だけを返す。
 */
function normalizeSchemaType(rawType: string): string {
	const slashIndex = Math.max(rawType.lastIndexOf('/'), rawType.lastIndexOf('#'));
	if (slashIndex !== -1) {
		return rawType.slice(slashIndex + 1);
	}
	const colonIndex = rawType.lastIndexOf(':');
	if (colonIndex !== -1) {
		return rawType.slice(colonIndex + 1);
	}
	return rawType;
}

function classifyNodeTier(node: Record<string, unknown>): 1 | 2 | null {
	const rawType = node['@type'];
	const types: string[] = [];
	if (typeof rawType === 'string') {
		types.push(rawType);
	} else if (Array.isArray(rawType)) {
		for (const item of rawType) {
			if (typeof item === 'string') types.push(item);
		}
	}
	let isTier2 = false;
	for (const t of types) {
		const name = normalizeSchemaType(t);
		if (TIER1_TYPES.has(name)) return 1;
		if (TIER2_TYPES.has(name)) isTier2 = true;
	}
	return isTier2 ? 2 : null;
}

function resolveIdRef(
	node: Record<string, unknown>,
	idMap: ReadonlyMap<string, Record<string, unknown>>,
): Record<string, unknown> {
	const ref = node['@id'];
	if (typeof ref === 'string') {
		const target = idMap.get(ref);
		if (target !== undefined) return target;
	}
	return node;
}

const EXPLICIT_SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;

/**
 * 抽出段階で明示スキームが `http` / `https` 以外の画像候補（`javascript:` / `data:` 等）と
 * 壊れた絶対 URL を除外し、後続の有効な候補へ進めるようにする。
 * 相対 URL（スキームなし）はここでは通し、ページ URL での解決と最終検証は `general.ts` が行う。
 */
function isAllowedImageCandidate(raw: string): boolean {
	// WHATWG URL は解析前にタブ・改行を除去するため、ここでも先に落としてバイパスを防ぐ
	const normalized = raw.replace(/[\t\r\n]/g, '').trim();
	const match = EXPLICIT_SCHEME_RE.exec(normalized);
	if (match == null) {
		return true;
	}
	const scheme = match[1].toLowerCase();
	if (scheme !== 'http' && scheme !== 'https') {
		return false;
	}
	try {
		const parsed = new URL(normalized);
		return parsed.protocol === 'http:' || parsed.protocol === 'https:';
	} catch {
		return false;
	}
}

function asAllowedImageString(value: unknown): string | undefined {
	const candidate = asNonEmptyString(value);
	if (candidate === undefined) return undefined;
	return isAllowedImageCandidate(candidate) ? candidate : undefined;
}

function extractImageCandidate(
	value: unknown,
	idMap: ReadonlyMap<string, Record<string, unknown>>,
	depth = 0,
): string | undefined {
	if (depth > MAX_JSON_LD_DEPTH) return undefined;

	const direct = asAllowedImageString(value);
	if (direct !== undefined) return direct;

	if (Array.isArray(value)) {
		const limit = Math.min(value.length, MAX_JSON_LD_NODES);
		for (let i = 0; i < limit; i++) {
			const candidate = extractImageCandidate(value[i], idMap, depth + 1);
			if (candidate !== undefined) return candidate;
		}
		return undefined;
	}

	if (isPlainRecord(value)) {
		const own = asAllowedImageString(value.url) ?? asAllowedImageString(value.contentUrl);
		if (own !== undefined) return own;
		const resolved = resolveIdRef(value, idMap);
		if (resolved !== value) {
			return asAllowedImageString(resolved.url) ?? asAllowedImageString(resolved.contentUrl);
		}
	}
	return undefined;
}

function extractNameCandidate(
	value: unknown,
	idMap: ReadonlyMap<string, Record<string, unknown>>,
	depth = 0,
): string | undefined {
	if (depth > MAX_JSON_LD_DEPTH) return undefined;

	const direct = asNonEmptyString(value);
	if (direct !== undefined) return direct;

	if (Array.isArray(value)) {
		const limit = Math.min(value.length, MAX_JSON_LD_NODES);
		for (let i = 0; i < limit; i++) {
			const candidate = extractNameCandidate(value[i], idMap, depth + 1);
			if (candidate !== undefined) return candidate;
		}
		return undefined;
	}

	if (isPlainRecord(value)) {
		const own = asNonEmptyString(value.name);
		if (own !== undefined) return own;
		const resolved = resolveIdRef(value, idMap);
		if (resolved !== value) {
			return asNonEmptyString(resolved.name);
		}
	}
	return undefined;
}

function parseJsonLdRaw(raw: string): unknown {
	try {
		return JSON.parse(raw);
	} catch {
		// 文字列リテラル内に生の制御文字が混入するサイトのみ修復して再パース
		try {
			return JSON.parse(escapeControlCharsInJsonStrings(raw));
		} catch {
			return undefined;
		}
	}
}

/**
 * フル HTML 内の `<script type="application/ld+json">` から汎用メタ情報のフォールバック候補を抽出する。
 * `<body>` 末尾に出力される JSON-LD（WordPress / Next.js / EC 等）も対象とする。
 *
 * DoS 防御のため、要素数・1 要素あたりのバイト長・再帰深さ・総ノード数に上限を設ける。
 */
export function extractJsonLdFallback($: cheerio.CheerioAPI): JsonLdFallback {
	try {
		const tier1Nodes: Record<string, unknown>[] = [];
		const tier2Nodes: Record<string, unknown>[] = [];
		const idMap = new Map<string, Record<string, unknown>>();
		let visitedNodes = 0;

		const collect = (value: unknown, depth: number): void => {
			if (depth > MAX_JSON_LD_DEPTH || visitedNodes >= MAX_JSON_LD_NODES) return;
			if (Array.isArray(value)) {
				for (const item of value) {
					if (visitedNodes >= MAX_JSON_LD_NODES) return;
					collect(item, depth + 1);
				}
				return;
			}
			if (!isPlainRecord(value)) return;

			visitedNodes++;
			const id = value['@id'];
			if (typeof id === 'string' && !idMap.has(id)) {
				idMap.set(id, value);
			}
			const tier = classifyNodeTier(value);
			if (tier === 1) {
				tier1Nodes.push(value);
			} else if (tier === 2) {
				tier2Nodes.push(value);
			}

			const graph = value['@graph'];
			if (Array.isArray(graph)) {
				collect(graph, depth + 1);
			}
		};

		let scriptCount = 0;
		for (const el of $('script[type]').toArray()) {
			if (scriptCount >= MAX_JSON_LD_SCRIPTS || visitedNodes >= MAX_JSON_LD_NODES) {
				break;
			}
			const typeAttr = el.attribs.type;
			const mime = typeAttr.split(';')[0].trim().toLowerCase();
			if (mime !== 'application/ld+json') continue;

			scriptCount++;
			const raw = $(el).text();
			if (!raw || raw.trim().length === 0) continue;
			if (Buffer.byteLength(raw, 'utf8') > MAX_JSON_LD_SCRIPT_BYTES) continue;

			const parsed = parseJsonLdRaw(raw);
			if (parsed !== undefined) {
				collect(parsed, 0);
			}
		}

		const result: JsonLdFallback = {};
		const candidates = [...tier1Nodes, ...tier2Nodes];
		for (const node of candidates) {
			if (result.title === undefined) {
				result.title = asNonEmptyString(node.headline) ?? asNonEmptyString(node.name);
			}
			if (result.description === undefined) {
				result.description = asNonEmptyString(node.description);
			}
			if (result.thumbnail === undefined) {
				result.thumbnail =
					extractImageCandidate(node.thumbnailUrl, idMap) ??
					extractImageCandidate(node.image, idMap);
			}
			if (result.sitename === undefined) {
				result.sitename =
					extractNameCandidate(node.publisher, idMap) ??
					extractNameCandidate(node.isPartOf, idMap);
			}
			if (
				result.title !== undefined &&
				result.description !== undefined &&
				result.thumbnail !== undefined &&
				result.sitename !== undefined
			) {
				break;
			}
		}

		return result;
	} catch {
		return {};
	}
}
