import type Summary from '@/summary.js';
import type { EmbedRenderResult } from '@/iplugin.js';
import { general, type GeneralScrapingOptions } from '@/general.js';
import { FACEBOOK_BOT_UA } from '@/utils/user-agents.js';
import { applyNsfwCardSuppression } from '@/utils/nsfw-card-suppress.js';
import { buildNsfwEmbedResult } from '@/utils/nsfw-embed-html.js';

export const name = 'dmm';

/**
 * DMM (FANZA) プラグイン。
 * `facebookexternalhit/1.1` UA で年齢認証ゲートを素通しして OGP を取得し、
 * card preview では NSFW 抑制 + `/embed` でフル表示の二層構造を適用する。
 */
export const skipRedirectResolution = true;

export function test(url: URL): boolean {
	const host = url.hostname;
	const isDmmHost = host === 'dmm.co.jp' || host.endsWith('.dmm.co.jp');
	if (!isDmmHost) return false;
	if (url.pathname.startsWith('/age_check')) return false;
	return true;
}

async function summarizeRaw(url: URL, opts?: GeneralScrapingOptions): Promise<Summary | null> {
	const summary = await general(url, { ...opts, pinnedUserAgent: FACEBOOK_BOT_UA });
	if (!summary) return null;
	return { ...summary, sensitive: true };
}

export async function summarize(url: URL, opts?: GeneralScrapingOptions): Promise<Summary | null> {
	const summary = await summarizeRaw(url, opts);
	if (!summary) return null;
	return applyNsfwCardSuppression(summary, url, opts?._embedBaseUrl);
}

export async function renderEmbed(url: URL, opts?: GeneralScrapingOptions): Promise<EmbedRenderResult> {
	const summary = await summarizeRaw(url, opts);
	if (!summary) {
		throw new Error('dmm renderEmbed: parseGeneral returned null');
	}
	return buildNsfwEmbedResult(summary, 'DMM');
}
