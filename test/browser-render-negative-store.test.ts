import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import Fastify from 'fastify';
import summalyPlugin from '@/index.js';
import { SqliteSummaryCache } from '@/utils/sqlite-cache.js';
import { BrowserRenderNegativeStore } from '@/utils/browser-render-negative-store.js';
import {
	DEFAULT_BROWSER_RENDER_NEGATIVE_TTL_MS,
	MAX_BROWSER_RENDER_UNRESCUABLE_TTL_MS,
	clearBrowserRenderHostStrikes,
	clearBrowserRenderNegativeStore,
	isBrowserRenderHostNegative,
	markBrowserRenderHostNegative,
	markBrowserRenderHostUnrescuable,
	resetBrowserRenderState,
	setBrowserRenderNegativeStore,
} from '@/utils/browser-render-fallback.js';

const DAY = 24 * 60 * 60 * 1000;

describe('Browser Run のネガティブキャッシュ', () => {
	const dirs: string[] = [];
	const stores: BrowserRenderNegativeStore[] = [];

	function tempDbPath(): string {
		const dir = mkdtempSync(join(tmpdir(), 'summaly-br-neg-'));
		dirs.push(dir);
		return join(dir, 'cache.sqlite');
	}

	async function openStore(path: string, nowMs?: number): Promise<BrowserRenderNegativeStore> {
		const store = await BrowserRenderNegativeStore.open(path, nowMs);
		stores.push(store);
		return store;
	}

	afterEach(() => {
		for (const s of stores.splice(0)) {
			clearBrowserRenderNegativeStore(s);
			s.close();
		}
		resetBrowserRenderState();
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	test('救えなかった回数ごとに TTL が 1 日 → 4 日 → 16 日 → 30 日と伸びる', () => {
		const t0 = 1_000_000;
		expect(markBrowserRenderHostUnrescuable('example.com', t0)).toBe(DEFAULT_BROWSER_RENDER_NEGATIVE_TTL_MS);
		expect(isBrowserRenderHostNegative('example.com', t0 + DAY - 1)).toBe(true);
		expect(isBrowserRenderHostNegative('example.com', t0 + DAY)).toBe(false);

		const t1 = t0 + DAY;
		expect(markBrowserRenderHostUnrescuable('example.com', t1)).toBe(4 * DAY);
		const t2 = t1 + 4 * DAY;
		expect(markBrowserRenderHostUnrescuable('example.com', t2)).toBe(16 * DAY);
		const t3 = t2 + 16 * DAY;
		expect(markBrowserRenderHostUnrescuable('example.com', t3)).toBe(MAX_BROWSER_RENDER_UNRESCUABLE_TTL_MS);
		expect(markBrowserRenderHostUnrescuable('example.com', t3 + 30 * DAY)).toBe(MAX_BROWSER_RENDER_UNRESCUABLE_TTL_MS);
	});

	test('期限内に続けて救えなかった (キューに並んだ同じホストの URL) ときは、回数も期限も進めない', () => {
		const t0 = 1_000_000;
		expect(markBrowserRenderHostUnrescuable('example.com', t0)).toBe(DAY);
		expect(markBrowserRenderHostUnrescuable('example.com', t0 + 1000)).toBe(DAY - 1000);
		// 期限が切れたあとに救えなかったら、次の段階 (4 日) になる
		expect(markBrowserRenderHostUnrescuable('example.com', t0 + DAY)).toBe(4 * DAY);
	});

	test('救えたときは回数を 0 にするが、期限内の記録の期限は残す', async () => {
		const store = await openStore(tempDbPath());
		setBrowserRenderNegativeStore(store);
		const t0 = 1_000_000;
		markBrowserRenderHostUnrescuable('example.com', t0);
		clearBrowserRenderHostStrikes('example.com', t0 + 1000);
		expect(isBrowserRenderHostNegative('example.com', t0 + 2000)).toBe(true);
		expect(store.get('example.com')).toEqual({ expiresAt: t0 + DAY, strikes: 0 });
		expect(markBrowserRenderHostUnrescuable('example.com', t0 + DAY)).toBe(DAY);
	});

	test('別のストアが登録されているときは、自分のストアを外しても登録を消さない', async () => {
		const a = await openStore(tempDbPath());
		const b = await openStore(tempDbPath());
		setBrowserRenderNegativeStore(a);
		setBrowserRenderNegativeStore(b);
		clearBrowserRenderNegativeStore(a);
		markBrowserRenderHostUnrescuable('example.com', Date.now());
		expect(b.get('example.com')?.strikes).toBe(1);
		expect(a.get('example.com')).toBeNull();
	});

	test('一時的な失敗は救えなかった回数を増やさない', () => {
		const t0 = 1_000_000;
		markBrowserRenderHostNegative('example.com', t0, 10 * 60 * 1000);
		expect(isBrowserRenderHostNegative('example.com', t0 + 1)).toBe(true);
		expect(markBrowserRenderHostUnrescuable('example.com', t0 + 20 * 60 * 1000)).toBe(DAY);
	});

	test('救えたら回数を消し、次に救えなかったときは 1 日から数え直す', async () => {
		const store = await openStore(tempDbPath());
		setBrowserRenderNegativeStore(store);
		const t0 = 1_000_000;
		markBrowserRenderHostUnrescuable('example.com', t0);
		markBrowserRenderHostUnrescuable('example.com', t0 + DAY);
		clearBrowserRenderHostStrikes('example.com', t0 + 10 * DAY);
		expect(store.get('example.com')).toBeNull();
		expect(markBrowserRenderHostUnrescuable('example.com', t0 + 10 * DAY)).toBe(DAY);
	});

	test('ストアに書いた内容は、メモリを消してストアを開き直しても残る (再起動を想定)', async () => {
		const path = tempDbPath();
		const t0 = Date.now();
		const first = await openStore(path, t0);
		setBrowserRenderNegativeStore(first);
		markBrowserRenderHostUnrescuable('WWW.Example.com', t0);
		markBrowserRenderHostUnrescuable('www.example.com', t0 + DAY);
		clearBrowserRenderNegativeStore(first);
		first.close();
		resetBrowserRenderState();

		const second = await openStore(path, t0);
		setBrowserRenderNegativeStore(second);
		expect(isBrowserRenderHostNegative('www.example.com', t0 + DAY + 3 * DAY)).toBe(true);
		expect(second.get('www.example.com')?.strikes).toBe(2);
		// 期限が切れても回数は残り、次は 16 日になる
		expect(markBrowserRenderHostUnrescuable('www.example.com', t0 + 6 * DAY)).toBe(16 * DAY);
	});

	test('L2 キャッシュと同じファイルに置いても、L2 キャッシュのスキーマ版管理を壊さない', async () => {
		const path = tempDbPath();
		const l2 = await SqliteSummaryCache.open({ path });
		const store = await openStore(path);
		store.put('example.com', { expiresAt: Date.now() + DAY, strikes: 1 });
		l2.close();
		store.close();

		const l2Again = await SqliteSummaryCache.open({ path });
		const storeAgain = await openStore(path);
		expect(l2Again.isOperational).toBe(true);
		expect(storeAgain.get('example.com')?.strikes).toBe(1);
		l2Again.close();
	});

	test('開けないパスでは何もしないストアになり、例外を投げない', async () => {
		const store = await openStore('/nonexistent-dir-for-summaly-test/cache.sqlite');
		store.put('example.com', { expiresAt: 1, strikes: 1 });
		expect(store.get('example.com')).toBeNull();
	});

	test('Fastify モード: sqlitePath と browserRender が有効ならストアを登録し、close で外す', async () => {
		const path = tempDbPath();
		const app = Fastify();
		await app.register(summalyPlugin, {
			sqliteCachePath: path,
			browserRender: {
				enabled: true,
				url: 'https://browser.example.com',
				secret: 's',
				timeoutMs: 1000,
				dailyBrowserSeconds: 10,
			},
		});
		await app.ready();
		markBrowserRenderHostUnrescuable('example.com', Date.now());
		await app.close();

		const store = await openStore(path);
		expect(store.get('example.com')?.strikes).toBe(1);
	});
});
