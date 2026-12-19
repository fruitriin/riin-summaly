import type * as cheerio from 'cheerio';
import type Summary from '@/summary.js';
import type { EmbedRenderResult } from '@/iplugin.js';
import { parseGeneral, type GeneralScrapingOptions } from '@/general.js';
import { scpaping } from '@/utils/got.js';
import { applyNsfwCardSuppression } from '@/utils/nsfw-card-suppress.js';
import { buildNsfwEmbedResult } from '@/utils/nsfw-embed-html.js';

export const name = 'nijie';

export function test(url: URL): boolean {
	return url.hostname === 'nijie.info';
}

export async function summarize(url: URL, opts?: GeneralScrapingOptions): Promise<Summary | null> {
	const summary = await summarizeRaw(url, opts);
	if (summary == null) return null;
	return applyNsfwCardSuppression(summary, url, opts?._embedBaseUrl);
}

async function summarizeRaw(url: URL, opts?: GeneralScrapingOptions): Promise<Summary | null> {
	const res = await scpaping(url.href, opts);
	const summary = await parseGeneral(url, res, opts);
	if (summary == null) return null;
	return enrichWithNijie(summary, res.$, url);
}

export async function renderEmbed(url: URL, opts?: GeneralScrapingOptions): Promise<EmbedRenderResult> {
	const summary = await summarizeRaw(url, opts);
	if (!summary) {
		throw new Error('nijie renderEmbed: parseGeneral returned null');
	}
	return buildNsfwEmbedResult(summary, 'nijie');
}

/**
 * JSON 文字列リテラル内部の未エスケープ制御文字 (U+0000-U+001F) だけをエスケープする。
 * 文字列外の構造的な改行・タブ（整形済み JSON-LD の空白）を壊さないようにスキャンする。
 */
function escapeControlCharsInJsonStrings(raw: string): string {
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

/**
 * nijie の view ページに含まれる JSON-LD `ImageObject` から description / thumbnail を補完する。
 * テストから直接呼べるよう export。
 */
export function enrichWithNijie(
	summary: Summary,
	$: cheerio.CheerioAPI,
	landingUrl: URL,
): Summary {
	if (landingUrl.pathname !== '/view.php') return summary;

	$('script[type="application/ld+json"]').each((_i, el) => {
		const raw = $(el).text();
		if (!raw) return;
		let data: unknown;
		try {
			data = JSON.parse(raw);
		} catch {
			// JSON-LD 文字列リテラル内に生の制御文字が混入するケースのみ修復して再パース
			try {
				data = JSON.parse(escapeControlCharsInJsonStrings(raw));
			} catch {
				return;
			}
		}
		if (typeof data !== 'object' || data === null) return;
		const d = data as Record<string, unknown>;
		if (d['@type'] !== 'ImageObject') return;

		if (typeof d.thumbnailUrl === 'string') {
			summary.thumbnail = d.thumbnailUrl;
		}
		if (typeof d.description === 'string' && summary.description == null) {
			summary.description = d.description;
		}
	});

	// nijie はアダルトコンテンツを含むため、view.php に着地していたら sensitive
	summary.sensitive = true;
	return summary;
}
