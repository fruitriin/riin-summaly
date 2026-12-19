import { describe, expect, test, vi } from 'vitest';
import { IconCache, normalizeIconCacheKey, type CachedIcon } from '@/utils/icon-cache.js';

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

	test('HIT / MISS で 2 回目は fetcher を呼ばず、返却値の変更でキャッシュが壊れない', async () => {
		const cache = new IconCache();
		const fetcher = vi.fn(async (): Promise<CachedIcon> => ({
			href: 'https://example.com/favicon.png',
			contentType: 'image/png',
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
		const fetcher = vi.fn(async (): Promise<CachedIcon> => ({
			href: 'https://example.com/favicon.png',
			contentType: 'image/png',
		}));

		await cache.get('https://example.com/favicon.png?v=1', fetcher);
		await cache.get('https://example.com/favicon.png?v=2', fetcher);
		expect(fetcher).toHaveBeenCalledTimes(2);
	});

	test('null 返却と throw はネガティブキャッシュされ 2 回目で fetcher を呼ばない', async () => {
		const cache = new IconCache();
		const nullFetcher = vi.fn(async () => null);
		const throwFetcher = vi.fn(async () => {
			throw new Error('network error');
		});

		expect(await cache.get('https://example.com/missing.ico', nullFetcher)).toBeNull();
		expect(await cache.get('https://example.com/missing.ico', nullFetcher)).toBeNull();
		expect(nullFetcher).toHaveBeenCalledTimes(1);

		expect(await cache.get('https://example.com/error.ico', throwFetcher)).toBeNull();
		expect(await cache.get('https://example.com/error.ico', throwFetcher)).toBeNull();
		expect(throwFetcher).toHaveBeenCalledTimes(1);
	});

	test('成功 TTL / 失敗 TTL の失効後に再 fetch される', async () => {
		const cache = new IconCache({ successTtlMs: 180, failureTtlMs: 30 });
		const okFetcher = vi.fn(async (): Promise<CachedIcon> => ({
			href: 'https://example.com/ok.png',
			contentType: 'image/png',
		}));
		const failFetcher = vi.fn(async () => null);

		await cache.get('https://example.com/ok.png', okFetcher);
		await cache.get('https://example.com/fail.ico', failFetcher);
		expect(okFetcher).toHaveBeenCalledTimes(1);
		expect(failFetcher).toHaveBeenCalledTimes(1);

		// 失敗 TTL のみ失効、成功 TTL はまだ有効
		await new Promise(resolve => setTimeout(resolve, 60));
		await cache.get('https://example.com/ok.png', okFetcher);
		await cache.get('https://example.com/fail.ico', failFetcher);
		expect(okFetcher).toHaveBeenCalledTimes(1);
		expect(failFetcher).toHaveBeenCalledTimes(2);

		// 成功 TTL も失効
		await new Promise(resolve => setTimeout(resolve, 150));
		await cache.get('https://example.com/ok.png', okFetcher);
		expect(okFetcher).toHaveBeenCalledTimes(2);
	});

	test('並列リクエストは in-flight を共有し fetcher は 1 回だけ呼ばれる', async () => {
		const cache = new IconCache();
		let resolveFetcher!: (value: CachedIcon) => void;
		const fetcher = vi.fn(() => new Promise<CachedIcon>((resolve) => {
			resolveFetcher = resolve;
		}));

		const promises = Array.from({ length: 5 }, () =>
			cache.get('https://example.com/favicon.png', fetcher));

		resolveFetcher({ href: 'https://example.com/favicon.png', contentType: 'image/png' });
		const results = await Promise.all(promises);

		expect(fetcher).toHaveBeenCalledTimes(1);
		for (const result of results) {
			expect(result).toEqual({ href: 'https://example.com/favicon.png', contentType: 'image/png' });
		}
	});

	test('maxEntries 超過で最も古いエントリが LRU evict される', async () => {
		const cache = new IconCache({ maxEntries: 2 });
		const makeFetcher = (href: string) => vi.fn(async (): Promise<CachedIcon> => ({ href, contentType: 'image/png' }));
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
		let resolveOld!: (value: CachedIcon) => void;
		const oldFetcher = vi.fn(() => new Promise<CachedIcon>((resolve) => {
			resolveOld = resolve;
		}));
		const newFetcher = vi.fn(async (): Promise<CachedIcon> => ({
			href: 'https://example.com/favicon.png',
			contentType: 'image/svg+xml',
		}));

		const oldPromise = cache.get('https://example.com/favicon.png', oldFetcher);
		cache.reset();

		// 旧 in-flight が後から解決
		resolveOld({ href: 'https://example.com/favicon.png', contentType: 'image/png' });
		const oldResult = await oldPromise;
		expect(oldResult?.contentType).toBe('image/png');
		expect(cache.size).toBe(0);

		// 新リクエストは旧結果ではなく新規 fetch を使う
		const newResult = await cache.get('https://example.com/favicon.png', newFetcher);
		expect(newFetcher).toHaveBeenCalledTimes(1);
		expect(newResult?.contentType).toBe('image/svg+xml');
	});
});
