import type Summary from '@/summary.js';
import { general, type GeneralScrapingOptions } from '@/general.js';

export const name = 'bluesky';

/** HEAD で取ると 404 が返るため初期 HEAD/GET probe をスキップして GET (`general` → `scpaping`) で取得する */
export const skipRedirectResolution = true;

export function test(url: URL): boolean {
	return url.hostname === 'bsky.app';
}

export async function summarize(url: URL, opts?: GeneralScrapingOptions): Promise<Summary | null> {
	return await general(url, opts);
}
