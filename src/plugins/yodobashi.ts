import type Summary from '@/summary.js';
import { general, type GeneralScrapingOptions } from '@/general.js';

export const name = 'yodobashi';

/**
 * ヨドバシカメラオンラインショップ (`www.yodobashi.com` / `yodobashi.com`) のプラグイン。
 * TLS / HTTP/2 レイヤーで bot を切断するため、HEAD probe をスキップして
 * 経路学習キャッシュの bootstrap (`yodobashi.com → curl_cffi`) から直接取得する。
 */
const YODOBASHI_HOST = /^(?:www\.)?yodobashi\.com$/;

export function test(url: URL): boolean {
	return YODOBASHI_HOST.test(url.hostname);
}

/** 終端確定 URL かつ HEAD も TLS 層で切断されるため初期 resolveRedirect をスキップ */
export const skipRedirectResolution = true;

export async function summarize(url: URL, opts?: GeneralScrapingOptions): Promise<Summary | null> {
	return await general(url, opts);
}
