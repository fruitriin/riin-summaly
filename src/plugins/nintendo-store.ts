import type Summary from '@/summary.js';
import { general, type GeneralScrapingOptions } from '@/general.js';
import { FACEBOOK_BOT_UA } from '@/utils/user-agents.js';

export const name = 'nintendo-store';

/**
 * My Nintendo Store (`store-jp.nintendo.com` 等) のプラグイン。
 * Akamai Bot Manager は `SummalyBot` UA に対して challenge URL (`*-wr.nintendo.com`) へ
 * リダイレクトするが、`facebookexternalhit/1.1` UA は allowlist されてフル OGP を返す。
 */
const NINTENDO_HOST = /^store(?:-[a-z]{2})?\.nintendo\.com$/;

/** HEAD probe (SummalyBot UA) で Akamai challenge URL へ書き換わるのを防ぐ */
export const skipRedirectResolution = true;

export function test(url: URL): boolean {
	return NINTENDO_HOST.test(url.hostname);
}

export async function summarize(url: URL, opts?: GeneralScrapingOptions): Promise<Summary | null> {
	return await general(url, { ...opts, pinnedUserAgent: FACEBOOK_BOT_UA });
}
