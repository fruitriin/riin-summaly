import type * as cheerio from 'cheerio';
import type Summary from '@/summary.js';
import type { EmbedRenderResult } from '@/iplugin.js';
import { parseGeneral, type GeneralScrapingOptions } from '@/general.js';
import { scpaping } from '@/utils/got.js';
import { clip } from '@/utils/clip.js';
import { applyNsfwCardSuppression } from '@/utils/nsfw-card-suppress.js';
import { buildNsfwEmbedResult } from '@/utils/nsfw-embed-html.js';

export const name = 'iwara';

const IWARA_HOST_RE = /(^|\.)iwara\.tv$/;

export function test(url: URL): boolean {
	return IWARA_HOST_RE.test(url.hostname);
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
	return enrichWithIwara(summary, res.$, url);
}

export async function renderEmbed(url: URL, opts?: GeneralScrapingOptions): Promise<EmbedRenderResult> {
	const summary = await summarizeRaw(url, opts);
	if (!summary) {
		throw new Error('iwara renderEmbed: parseGeneral returned null');
	}
	return buildNsfwEmbedResult(summary, 'iwara');
}

/**
 * iwara 固有の DOM 後処理。テストから直接呼べるよう export。
 *
 * @param summary `parseGeneral` から返ってきた Summary（mutate して返す）
 * @param $ scpaping の cheerio インスタンス
 * @param landingUrl 相対サムネイル URL を絶対 URL へ解決するためのベース URL
 */
export function enrichWithIwara(
	summary: Summary,
	$: cheerio.CheerioAPI,
	landingUrl: URL,
): Summary {
	if (summary.description == null) {
		const cleaned = $('.field-type-text-with-summary').text().trim();
		if (cleaned.length > 0 && cleaned !== summary.title) {
			summary.description = clip(cleaned, 500);
		}
	}

	if (summary.thumbnail == null) {
		const candidate = $('#video-player').attr('poster')
			?? $('.field-name-field-images a').first().attr('href');
		if (candidate != null && candidate !== '') {
			try {
				summary.thumbnail = new URL(candidate, landingUrl.href).href;
			} catch {
				// 不正な URL は無視
			}
		}
	}

	summary.sensitive = true;

	return summary;
}
