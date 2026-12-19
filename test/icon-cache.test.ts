import { describe, expect, test, vi } from 'vitest';
import {
	IconCache,
	isTransientIconError,
	normalizeIconCacheKey,
	type IconFetchResult,
} from '@/utils/icon-cache.js';
import { StatusError } from '@/utils/status-error.js';

describe('icon-cache (phase21.3)', () => {
	test('normalizeIconCacheKey はフラグメントのみ除去しクエリ文字列を保持する', () => {
		expect(normalizeIconCacheKey('https://example.com/favicon.ico#a'))
			.toBe('https://example.com/favicon.ico');
		expect(normalizeIconCacheKey('https://example.com/favicon.ico#b'))
			.toBe('https://example.com/favicon.ico');
		expect(normalizeIconCacheKey('https://example.com/favicon.ico?v=1'))
			.not.toBe(normalizeIconCacheKey('https://example.com/favicon.ico?v=2'));
		expect(normalizeIconCacheKey('not-a-url')).toBe('not-a-url');
	});

	test('isTransientIconError は 4xx（408/429 除く）のみ恒久失敗 (false) として扱う', () => {
		expect(isTransientIconError(new StatusError('404 Not Found', 404, 'Not Found'))).toBe(false);
		expect(isTransientIconError(new StatusError('403 Forbidden', 403, 'Forbidden'))).toBe(false);
		expect(isTransientIconError(new StatusError('410 Gone', 410, 'Gone'))).toBe(false);

		expect(isTransientIconError(new StatusError('408 Request Timeout', 408, 'Request Timeout'))).toBe(true);
		expect(isTransientIconError(new StatusError('429 Too Many Requests', 429, 'Too Many Requests'))).toBe(true);
		expect(isTransientIconError(new StatusError('500 Internal Server Error', 500, 'Internal Server Error'))).toBe(true);
		expect(isTransientIconError(new StatusError('503 Service Unavailable', 503, 'Service Unavailable'))).toBe(true);
		expect(isTransientIconError(new Error('Timeout awaiting response'))).toBe(true);
		expect(isTransientIconError(new Error('ECONNRESET'))).toBe(true);
	});

	test('HIT / MISS で 2 回目は fetcher を呼ばず、返却値の変更でキャッシュが壊れない', async () => {
		const cache = new IconCache();
		const fetcher = vi.fn(async (): Promise<IconFetchResult> => ({
			value: {
				href: 'https://example.com/favicon.png',
				contentType: 'image/png',
			},
		}));

		const first = await cache.get('https://example.com/favicon.png#1', fetcher);
		expect(first).toEqual({ href: 'https://example.com/favicon.png', contentType: 'image/png' });
		expect(fetcher).toHaveBeenCalledTimes(1);

		// 呼出元が返却オブジェクトを書き換えてもキャッシュ内は影響を受けない
		first!.href = 'https://evil.example/mutated.png';

		const second = await cache.get('https://example.com/favicon.png#2', fetcher);
		expect(second).toEqual({ href: 'https://example.com/favicon.png', contentType: 'image/png' });
		expect(fetcher).toHaveBeenCalledTimes(1);
	});

	test('クエリ違い（?v=1 と ?v=2）は別エントリとして扱う', async () => {
		const cache = new IconCache();
		const fetcher = vi.fn(async (): Promise<IconFetchResult> => ({
			value: {
				href: 'https://example.com/favicon.png',
				contentType: 'image/png',
			},
		}));

		await cache.get('https://example.com/favicon.png?v=1', fetcher);
		await cache.get('https://example.com/favicon.png?v=2', fetcher);
		expect(fetcher).toHaveBeenCalledTimes(2);
	});

	test('恒久失敗・一時失敗・throw はネガティブキャッシュされ 2 回目で fetcher を呼ばない', async () => {
		const cache = new IconCache();
		const permanentFetcher = vi.fn(async (): Promise<IconFetchResult> => ({ value: null, transient: false }));
		const transientFetcher = vi.fn(async (): Promise<IconFetchResult> => ({ value: null, transient: true }));
		const throwFetcher = vi.fn(async (): Promise<IconFetchResult> => {
			throw new Error('network error');
		});

		expect(await cache.get('https://example.com/missing.ico', permanentFetcher)).toBeNull();
		expect(await cache.get('https://example.com/missing.ico', permanentFetcher)).toBeNull();
		expect(permanentFetcher).toHaveBeenCalledTimes(1);

		expect(await cache.get('https://example.com/timeout.ico', transientFetcher)).toBeNull();
		expect(await cache.get('https://example.com/timeout.ico', transientFetcher)).toBeNull();
		expect(transientFetcher).toHaveBeenCalledTimes(1);

		expect(await cache.get('https://example.com/error.ico', throwFetcher)).toBeNull();
		expect(await cache.get('https://example.com/error.ico', throwFetcher)).toBeNull();
		expect(throwFetcher).toHaveBeenCalledTimes(1);
	});

	test('成功・恒久失敗 (404 等)・一時失敗 (タイムアウト / 5xx 等) で TTL が分かれ失効後に再 fetch される', async () => {
		const cache = new IconCache({
			successTtlMs: 600,
			failureTtlMs: 250,
			transientFailureTtlMs: 60,
		});
		const okFetcher = vi.fn(async (): Promise<IconFetchResult> => ({
			value: {
				href: 'https://example.com/ok.png',
				contentType: 'image/png',
			},
		}));
		const permanentFailFetcher = vi.fn(async (): Promise<IconFetchResult> => ({
			value: null,
			transient: false,
		}));
		const transientFailFetcher = vi.fn(async (): Promise<IconFetchResult> => ({
			value: null,
			transient: true,
		}));
		const throwFetcher = vi.fn(async (): Promise<IconFetchResult> => {
			throw new Error('503 or timeout');
		});

		await cache.get('https://example.com/ok.png', okFetcher);
		await cache.get('https://example.com/404.ico', permanentFailFetcher);
		await cache.get('https://example.com/5xx.ico', transientFailFetcher);
		await cache.get('https://example.com/timeout.ico', throwFetcher);
		expect(okFetcher).toHaveBeenCalledTimes(1);
		expect(permanentFailFetcher).toHaveBeenCalledTimes(1);
		expect(transientFailFetcher).toHaveBeenCalledTimes(1);
		expect(throwFetcher).toHaveBeenCalledTimes(1);

		// 110ms 後: 一時失敗 (60ms) と throw のみ失効、恒久失敗 (250ms) と成功 (600ms) はまだ有効
		await new Promise(resolve => setTimeout(resolve, 110));
		await cache.get('https://example.com/ok.png', okFetcher);
		await cache.get('https://example.com/404.ico', permanentFailFetcher);
		await cache.get('https://example.com/5xx.ico', transientFailFetcher);
		await cache.get('https://example.com/timeout.ico', throwFetcher);
		expect(okFetcher).toHaveBeenCalledTimes(1);
		expect(permanentFailFetcher).toHaveBeenCalledTimes(1);
		expect(transientFailFetcher).toHaveBeenCalledTimes(2);
		expect(throwFetcher).toHaveBeenCalledTimes(2);

		// さらに 200ms 後（計 310ms）: 恒久失敗も失効、成功はまだ有効
		await new Promise(resolve => setTimeout(resolve, 200));
		await cache.get('https://example.com/ok.png', okFetcher);
		await cache.get('https://example.com/404.ico', permanentFailFetcher);
		expect(okFetcher).toHaveBeenCalledTimes(1);
		expect(permanentFailFetcher).toHaveBeenCalledTimes(2);

		// さらに 350ms 後（計 660ms）: 成功も失効
		await new Promise(resolve => setTimeout(resolve, 350));
		await cache.get('https://example.com/ok.png', okFetcher);
		expect(okFetcher).toHaveBeenCalledTimes(2);
	});

	test('並列リクエストは in-flight を共有し fetcher は 1 回だけ呼ばれる', async () => {
		const cache = new IconCache();
		let resolveFetcher!: (value: IconFetchResult) => void;
		const fetcher = vi.fn(() => new Promise<IconFetchResult>((resolve) => {
			resolveFetcher = resolve;
		}));

		const promises = Array.from({ length: 5 }, () =>
			cache.get('https://example.com/favicon.png', fetcher));

		resolveFetcher({
			value: { href: 'https://example.com/favicon.png', contentType: 'image/png' },
		});
		const results = await Promise.all(promises);

		expect(fetcher).toHaveBeenCalledTimes(1);
		for (const result of results) {
			expect(result).toEqual({ href: 'https://example.com/favicon.png', contentType: 'image/png' });
		}
	});

	test('maxEntries 超過で最も古いエントリが LRU evict される', async () => {
		const cache = new IconCache({ maxEntries: 2 });
		const makeFetcher = (href: string) => vi.fn(async (): Promise<IconFetchResult> => ({
			value: { href, contentType: 'image/png' },
		}));
		const fA = makeFetcher('https://a.example/favicon.png');
		const fB = makeFetcher('https://b.example/favicon.png');
		const fC = makeFetcher('https://c.example/favicon.png');

		await cache.get('https://a.example/favicon.png', fA);
		await cache.get('https://b.example/favicon.png', fB);
		// b を参照して MRU に移動（a が LRU）
		await cache.get('https://b.example/favicon.png', fB);
		await cache.get('https://c.example/favicon.png', fC);
		expect(cache.size).toBe(2);

		await cache.get('https://b.example/favicon.png', fB);
		expect(fB).toHaveBeenCalledTimes(1);

		await cache.get('https://a.example/favicon.png', fA);
		expect(fA).toHaveBeenCalledTimes(2);
	});

	test('reset() 前に開始した in-flight が完了しても新キャッシュを汚染しない', async () => {
		const cache = new IconCache();
		let resolveOld!: (value: IconFetchResult) => void;
		const oldFetcher = vi.fn(() => new Promise<IconFetchResult>((resolve) => {
			resolveOld = resolve;
		}));
		const newFetcher = vi.fn(async (): Promise<IconFetchResult> => ({
			value: { href: 'https://example.com/favicon.png', contentType: 'image/svg+xml' },
		}));

		const oldPromise = cache.get('https://example.com/favicon.png', oldFetcher);
		cache.reset();

		// 旧 in-flight が後から解決
		resolveOld({
			value: { href: 'https://example.com/favicon.png', contentType: 'image/png' },
		});
		const oldResult = await oldPromise;
		expect(oldResult?.contentType).toBe('image/png');
		expect(cache.size).toBe(0);

		// 新リクエストは旧結果ではなく新規 fetch を使う
		const newResult = await cache.get('https://example.com/favicon.png', newFetcher);
		expect(newFetcher).toHaveBeenCalledTimes(1);
		expect(newResult?.contentType).toBe('image/svg+xml');
	});
});
