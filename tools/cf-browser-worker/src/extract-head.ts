/**
 * レンダリング後 HTML から OGP / メタデータ関連タグのみを抜き出す軽量スキャナ。
 *
 * 実サイトの <head> は巨大なインライン <script> の後ろに og:title が置かれることがあるため、
 * 生 HTML の先頭バイト切り詰めは行わず、不要要素を読み飛ばして抽出結果に上限を設ける。
 */

const DEFAULT_MAX_HEAD_BYTES = 131_072;
const MAX_SCAN_CHARS = 4 * 1024 * 1024;
const MAX_JSON_LD_BLOCKS = 10;
const MAX_JSON_LD_BLOCK_BYTES = 64 * 1024;

const ALLOWED_LINK_RELS = new Set([
	'icon',
	'apple-touch-icon',
	'apple-touch-icon-precomposed',
	'image_src',
	'canonical',
]);

const ALLOWED_ALTERNATE_TYPES = new Set([
	'application/activity+json',
	'application/json+oembed',
]);

const HTML_PREFIX = '<!DOCTYPE html><html><head>\n';
const HTML_SUFFIX = '\n</head><body></body></html>';
const TEXT_ENCODER = new TextEncoder();

function isNameChar(code: number): boolean {
	return (
		(code >= 48 && code <= 57) // 0-9
		|| (code >= 65 && code <= 90) // A-Z
		|| (code >= 97 && code <= 122) // a-z
		|| code === 45 // -
		|| code === 58 // :
		|| code === 95 // _
	);
}

function isWhitespace(code: number): boolean {
	return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

/** クォート内の `>` を無視して開始タグの閉じ `>` 位置を返す。見つからなければ -1 */
function findTagEnd(html: string, start: number): number {
	const len = html.length;
	let quote = 0;
	for (let i = start; i < len; i++) {
		const ch = html.charCodeAt(i);
		if (quote !== 0) {
			if (ch === quote) quote = 0;
		} else if (ch === 34 || ch === 39) { // " or '
			quote = ch;
		} else if (ch === 62) { // >
			return i;
		}
	}
	return -1;
}

/** 開始タグ内文字列から属性を小文字キーで抽出する */
function parseAttributes(rawAttrs: string): Map<string, string> {
	const attrs = new Map<string, string>();
	const len = rawAttrs.length;
	let i = 0;
	while (i < len) {
		while (i < len && (isWhitespace(rawAttrs.charCodeAt(i)) || rawAttrs.charCodeAt(i) === 47)) i++;
		if (i >= len) break;

		const nameStart = i;
		while (i < len && isNameChar(rawAttrs.charCodeAt(i))) i++;
		if (i === nameStart) {
			i++;
			continue;
		}
		const name = rawAttrs.slice(nameStart, i).toLowerCase();

		while (i < len && isWhitespace(rawAttrs.charCodeAt(i))) i++;
		if (i >= len || rawAttrs.charCodeAt(i) !== 61) { // =
			if (!attrs.has(name)) attrs.set(name, '');
			continue;
		}
		i++; // skip '='
		while (i < len && isWhitespace(rawAttrs.charCodeAt(i))) i++;
		if (i >= len) {
			if (!attrs.has(name)) attrs.set(name, '');
			break;
		}

		const q = rawAttrs.charCodeAt(i);
		let value = '';
		if (q === 34 || q === 39) {
			i++;
			const valStart = i;
			while (i < len && rawAttrs.charCodeAt(i) !== q) i++;
			value = rawAttrs.slice(valStart, i);
			if (i < len) i++;
		} else {
			const valStart = i;
			while (i < len && !isWhitespace(rawAttrs.charCodeAt(i)) && rawAttrs.charCodeAt(i) !== 62) i++;
			value = rawAttrs.slice(valStart, i);
		}
		if (!attrs.has(name)) attrs.set(name, value);
	}
	return attrs;
}

/** raw text 要素などの閉じタグ (`</tagName ...>`) の開始・終了位置を探す */
function findClosingTag(html: string, from: number, lowerTag: string): { start: number; end: number } | null {
	const len = html.length;
	const targetLen = lowerTag.length;
	let pos = from;
	while (pos < len) {
		const lt = html.indexOf('</', pos);
		if (lt === -1) return null;
		const nameStart = lt + 2;
		if (html.slice(nameStart, nameStart + targetLen).toLowerCase() === lowerTag) {
			const afterName = nameStart + targetLen;
			const ch = afterName < len ? html.charCodeAt(afterName) : 62;
			if (ch === 62 || isWhitespace(ch) || ch === 47) {
				const closeGt = html.indexOf('>', afterName);
				if (closeGt !== -1) {
					return { start: lt, end: closeGt + 1 };
				}
				return { start: lt, end: len };
			}
		}
		pos = lt + 2;
	}
	return null;
}

function shouldKeepLink(attrs: Map<string, string>): boolean {
	const relRaw = attrs.get('rel');
	if (!relRaw) return false;
	const relTokens = relRaw.toLowerCase().split(/\s+/).filter(Boolean);
	for (const token of relTokens) {
		if (ALLOWED_LINK_RELS.has(token)) return true;
	}
	if (relTokens.includes('alternate')) {
		const typeRaw = attrs.get('type') ?? '';
		const mime = typeRaw.split(';')[0].trim().toLowerCase();
		if (ALLOWED_ALTERNATE_TYPES.has(mime)) return true;
	}
	return false;
}

function isJsonLdScript(attrs: Map<string, string>): boolean {
	const typeRaw = attrs.get('type') ?? '';
	const mime = typeRaw.split(';')[0].trim().toLowerCase();
	return mime === 'application/ld+json';
}

function byteLength(s: string): number {
	return TEXT_ENCODER.encode(s).byteLength;
}

/**
 * HTML から `<title>`・`<meta>`・関連 `<link>`・`<script type="application/ld+json">` を抜き出し、
 * UTF-8 `maxBytes` 以内に収まる最小 HTML を組み立てて返す。
 */
export function extractHeadMetadata(html: string, maxBytes = DEFAULT_MAX_HEAD_BYTES): string {
	const scanEnd = Math.min(html.length, MAX_SCAN_CHARS);
	const source = scanEnd < html.length ? html.slice(0, scanEnd) : html;

	const primaryParts: string[] = [];
	const jsonLdParts: string[] = [];
	let hasTitle = false;
	let hasBase = false;

	let pos = 0;
	const len = source.length;
	while (pos < len) {
		const lt = source.indexOf('<', pos);
		if (lt === -1) break;

		// HTML コメントを読み飛ばす
		if (source.startsWith('<!--', lt)) {
			const commentEnd = source.indexOf('-->', lt + 4);
			if (commentEnd === -1) break;
			pos = commentEnd + 3;
			continue;
		}

		// 閉じタグや宣言は読み飛ばす
		if (lt + 1 >= len) break;
		const nextCh = source.charCodeAt(lt + 1);
		if (nextCh === 47 || nextCh === 33 || nextCh === 63) { // '/', '!', '?'
			const gt = findTagEnd(source, lt + 2);
			if (gt === -1) break;
			pos = gt + 1;
			continue;
		}

		let nameEnd = lt + 1;
		while (nameEnd < len && isNameChar(source.charCodeAt(nameEnd))) nameEnd++;
		if (nameEnd === lt + 1) {
			pos = lt + 1;
			continue;
		}

		const tagName = source.slice(lt + 1, nameEnd).toLowerCase();
		const tagEnd = findTagEnd(source, nameEnd);
		if (tagEnd === -1) break;

		const afterOpen = tagEnd + 1;
		const rawAttrs = source.slice(nameEnd, tagEnd);
		const isSelfClosing = rawAttrs.trimEnd().endsWith('/');

		if (tagName === 'script') {
			if (isSelfClosing) {
				pos = afterOpen;
				continue;
			}
			const close = findClosingTag(source, afterOpen, 'script');
			const attrs = parseAttributes(rawAttrs);
			if (close !== null) {
				if (isJsonLdScript(attrs) && jsonLdParts.length < MAX_JSON_LD_BLOCKS) {
					const block = source.slice(lt, close.end);
					if (byteLength(block) <= MAX_JSON_LD_BLOCK_BYTES) {
						jsonLdParts.push(block);
					}
				}
				pos = close.end;
			} else {
				break;
			}
			continue;
		}

		if (tagName === 'style' || tagName === 'svg' || tagName === 'template') {
			if (isSelfClosing) {
				pos = afterOpen;
				continue;
			}
			const close = findClosingTag(source, afterOpen, tagName);
			pos = close !== null ? close.end : len;
			continue;
		}

		if (tagName === 'base') {
			if (!hasBase) {
				const attrs = parseAttributes(rawAttrs);
				const href = attrs.get('href');
				if (href !== undefined && href.trim() !== '') {
					hasBase = true;
					primaryParts.push(source.slice(lt, afterOpen));
				}
			}
			pos = afterOpen;
			continue;
		}

		if (tagName === 'meta') {
			primaryParts.push(source.slice(lt, afterOpen));
			pos = afterOpen;
			continue;
		}

		if (tagName === 'link') {
			const attrs = parseAttributes(rawAttrs);
			if (shouldKeepLink(attrs)) {
				primaryParts.push(source.slice(lt, afterOpen));
			}
			pos = afterOpen;
			continue;
		}

		if (tagName === 'title') {
			if (isSelfClosing) {
				pos = afterOpen;
				continue;
			}
			const close = findClosingTag(source, afterOpen, 'title');
			if (close !== null) {
				if (!hasTitle) {
					hasTitle = true;
					primaryParts.push(`<title>${source.slice(afterOpen, close.start)}</title>`);
				}
				pos = close.end;
			} else {
				break;
			}
			continue;
		}

		pos = afterOpen;
	}

	const wrapperBytes = byteLength(HTML_PREFIX) + byteLength(HTML_SUFFIX);
	const effectiveBudget = Math.max(0, maxBytes - wrapperBytes);
	const selected: string[] = [];
	let usedBytes = 0;

	const tryAppend = (part: string): void => {
		const sepBytes = selected.length > 0 ? 1 : 0; // '\n'
		const partBytes = byteLength(part);
		if (usedBytes + sepBytes + partBytes > effectiveBudget) return;
		selected.push(part);
		usedBytes += sepBytes + partBytes;
	};

	// 大きい JSON-LD が <title> / <meta> を押し出さないよう、primary を先に詰める
	for (const part of primaryParts) tryAppend(part);
	for (const part of jsonLdParts) tryAppend(part);

	return `${HTML_PREFIX}${selected.join('\n')}${HTML_SUFFIX}`;
}
