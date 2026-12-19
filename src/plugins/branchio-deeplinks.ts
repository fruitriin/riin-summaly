import type Summary from '@/summary.js';
import { general, type GeneralScrapingOptions } from '@/general.js';

export const name = 'branchio-deeplinks';

const BRANCHIO_HOST_RE = /^[a-z0-9-]+\.app\.link$/i;

export function test(url: URL): boolean {
	// Branch.io を使用したディープリンクにマッチ
	return BRANCHIO_HOST_RE.test(url.hostname) || url.hostname === 'spotify.link';
}

export async function summarize(url: URL, opts?: GeneralScrapingOptions): Promise<Summary | null> {
	// https://help.branch.io/using-branch/docs/creating-a-deep-link#redirections
	// 呼び出し元の URL インスタンスを mutate しないよう複製してから `$web_only=true` を設定する
	const target = new URL(url.href);
	target.searchParams.set('$web_only', 'true');

	return await general(target, opts);
}
