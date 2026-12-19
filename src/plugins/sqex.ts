import type Summary from '@/summary.js';
import { general, type GeneralScrapingOptions } from '@/general.js';

export const name = 'sqex';

/**
 * Square Enix e-STORE (`store.jp.square-enix.com`) のプラグイン。
 * データセンター IP に対して HTTP 200 + 404 ページ本文を返すため、
 * 経路学習キャッシュの bootstrap (`store.jp.square-enix.com → proxy`) から直接取得する。
 * 短縮 URL `sqex.to/<id>` は `KNOWN_SHORT_HOSTS` 経由で展開後にこのプラグインにマッチする。
 */
const SQEX_HOST = /^(?:www\.)?store\.jp\.square-enix\.com$/;

export function test(url: URL): boolean {
	return SQEX_HOST.test(url.hostname);
}

export async function summarize(url: URL, opts?: GeneralScrapingOptions): Promise<Summary | null> {
	return await general(url, opts);
}
