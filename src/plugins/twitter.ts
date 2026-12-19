/**
 * X (旧 Twitter) プラグイン。
 *
 * X は `SummalyBot` UA には OGP を返さないが、`Twitterbot/1.0` UA には返す。
 * UA を固定して `(twitter|x).com/<user>/status/<id>` を取得し、OGP を読む。
 *
 * **センシティブな投稿**: X が `<meta name="rating" content="adult">` を付け、画像をアバターに差し替えて返す。
 * `parseGeneral` がこの meta を見て `sensitive: true` にする。
 *
 * **player は null** で返す: Misskey 側に「ポストを展開する」機能があり、iframe player を返すと
 * 重複表示になるため。
 *
 * **oEmbed のリンクは消してから parseGeneral に渡す**: X の HTML には `publish.x.com/oembed` への
 * `<link type="application/json+oembed">` があり、そのままだと `parseGeneral` がプレビューのたびに取得する。
 * X の oEmbed は iframe ではなく blockquote + script を返すので player にならず、player は上で null にもするため、
 * 取得しても結果を使わない。
 */

import type Summary from '@/summary.js';
import { parseGeneral, type GeneralScrapingOptions } from '@/general.js';
import { scpaping } from '@/utils/got.js';
import { TWITTER_BOT_UA } from '@/utils/user-agents.js';

export const name = 'twitter';

export function test(url: URL): boolean {
	return /^(?:twitter|x)\.com$/.test(url.hostname) && /^\/[^/]+\/status\/\d+/.test(url.pathname);
}

export async function summarize(url: URL, opts?: GeneralScrapingOptions): Promise<Summary | null> {
	const res = await scpaping(url.href, { ...opts, pinnedUserAgent: TWITTER_BOT_UA });
	res.$('link[type="application/json+oembed"]').remove();
	const summary = await parseGeneral(url, res);
	if (summary == null) return null;

	return {
		...summary,
		icon: 'https://abs.twimg.com/favicons/twitter.3.ico',
		sitename: 'X',
		player: { url: null, width: null, height: null, allow: [] },
	};
}
