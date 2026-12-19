import type Summary from '@/summary.js';
import { parseGeneral, type GeneralScrapingOptions } from '@/general.js';
import { scpaping } from '@/utils/got.js';
import { FACEBOOK_BOT_UA } from '@/utils/user-agents.js';

export const name = 'shazam';

/**
 * Shazam の共有 URL (`/track/<shazamId>`) のプラグイン。
 *
 * `/track/<id>` を Apple Music 由来の `/song/<appleId>/<slug>` に解決するのは
 * `facebookexternalhit` / `Slackbot-LinkExpanding` UA のときだけ (307 リダイレクト)。
 * それ以外の bot UA (`SummalyBot` / `Twitterbot` / `Discordbot`) には CDN キャッシュ済みの
 * **ID と無関係な固定ページ** が 200 で返るため、エラーにならずに別の曲のプレビューが出てしまう。
 * UA を固定して取得することで正しい曲ページに辿り着く。
 *
 * 曲名の表記は `Accept-Language` ではなくパスのロケール接頭辞 (`/ja-jp/`) で決まるため、
 * `lang` を接頭辞に変換する。未知のロケールは Shazam 側が接頭辞を剥がしてフォールバックする。
 */
const TRACK_PATH = /^\/(?:([^/]+)\/)?track\/(\d+)\/?$/;
const LOCALE = /^[a-z]{2}-[a-z]{2}$/i;

/** HEAD probe は SummalyBot UA で固定ページに当たるだけなので省く */
export const skipRedirectResolution = true;

export function test(url: URL): boolean {
	return (url.hostname === 'www.shazam.com' || url.hostname === 'shazam.com') && TRACK_PATH.test(url.pathname);
}

/** `/track/<id>` URL をロケール接頭辞付きで組み直す (クエリは落とす)。URL 側のロケールを優先 */
export function buildTrackUrl(url: URL, lang?: string | null): string {
	const m = TRACK_PATH.exec(url.pathname);
	if (m == null) return url.href;
	const locale = [m[1], lang].find(l => l != null && LOCALE.test(l));
	return `${url.origin}${locale ? `/${locale.toLowerCase()}` : ''}/track/${m[2]}`;
}

export async function summarize(url: URL, opts?: GeneralScrapingOptions): Promise<Summary | null> {
	const res = await scpaping(buildTrackUrl(url, opts?.lang), { ...opts, pinnedUserAgent: FACEBOOK_BOT_UA });
	return await parseGeneral(res.response.url || url, res, opts);
}
