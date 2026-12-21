import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, test, vi } from 'vitest';
import Fastify from 'fastify';
import summalyPlugin from '@/index.js';
import { SqliteSummaryCache } from '@/utils/sqlite-cache.js';
import { BrowserRenderNegativeStore } from '@/utils/browser-render-negative-store.js';
import {
	BROWSER_RENDER_FETCH_ERROR_MIN_INTERVAL_MS,
	DEFAULT_BROWSER_RENDER_NEGATIVE_TTL_MS,
	MAX_BROWSER_RENDER_UNRESCUABLE_TTL_MS,
	clearBrowserRenderHostStrikes,
	clearBrowserRenderNegativeStore,
	isBrowserRenderHostNegative,
	markBrowserRenderHostNegative,
	markBrowserRenderHostUnrescuable,
	recordBrowserRenderFetchError,
	recordBrowserRenderRescue,
	resetBrowserRenderState,
	shouldRenderDirect,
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

	test('取得エラー側 (fetch_error・direct) で救えなかったときは 1 時間 → 1 日 → 4 日 → 16 日 → 30 日と伸びる', () => {
		const HOUR = 60 * 60 * 1000;
		for (const trigger of ['fetch_error', 'direct'] as const) {
			const host = `${trigger}.example.com`;
			let t = 1_000_000;
			const ttls: number[] = [];
			for (let i = 0; i < 6; i++) {
				const ttl = markBrowserRenderHostUnrescuable(host, t, trigger);
				ttls.push(ttl);
				t += ttl;
			}
			expect(ttls).toEqual([HOUR, DAY, 4 * DAY, 16 * DAY, MAX_BROWSER_RENDER_UNRESCUABLE_TTL_MS, MAX_BROWSER_RENDER_UNRESCUABLE_TTL_MS]);
		}
		// thin で 1 回救えなかったホストが取得エラー側で救えなかったら、1 日 (2 段目) になる
		const t0 = 1_000_000;
		expect(markBrowserRenderHostUnrescuable('mixed.example.com', t0, 'thin')).toBe(DAY);
		expect(markBrowserRenderHostUnrescuable('mixed.example.com', t0 + DAY, 'fetch_error')).toBe(DAY);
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
		expect(store.get('example.com')).toEqual({
			expiresAt: t0 + DAY,
			strikes: 0,
			firstErrorAt: null,
			rescuedAt: t0 + 1000,
			rescueStreak: 0,
			directSince: null,
			normalProbeAt: null,
		});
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
		expect(store.get('example.com')).toEqual({
			expiresAt: 0,
			strikes: 0,
			firstErrorAt: null,
			rescuedAt: t0 + 10 * DAY,
			rescueStreak: 0,
			directSince: null,
			normalProbeAt: null,
		});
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
		store.put('example.com', { expiresAt: Date.now() + DAY, strikes: 1, firstErrorAt: null, rescuedAt: null, rescueStreak: 0, directSince: null, normalProbeAt: null });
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
		store.put('example.com', { expiresAt: 1, strikes: 1, firstErrorAt: null, rescuedAt: null, rescueStreak: 0, directSince: null, normalProbeAt: null });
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

	test('v1 テーブルを v3 へ移行して v1 を削除し、PRAGMA user_version を変更しない', async () => {
		const path = tempDbPath();
		const l2 = await SqliteSummaryCache.open({ path });
		l2.close();

		const now = Date.now();
		const rawDb = new DatabaseSync(path);
		const versionBefore = rawDb.prepare('PRAGMA user_version').get() as { user_version: number };
		rawDb.exec(`CREATE TABLE browser_render_negative_v1 (
			host TEXT PRIMARY KEY,
			expires_at INTEGER NOT NULL,
			strikes INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		);`);
		rawDb.prepare(
			'INSERT INTO browser_render_negative_v1 (host, expires_at, strikes, updated_at) VALUES (?, ?, ?, ?)',
		).run('legacy.example.com', now + 4 * DAY, 2, now);
		rawDb.close();

		const store = await openStore(path, now);
		expect(store.get('legacy.example.com')).toEqual({
			expiresAt: now + 4 * DAY,
			strikes: 2,
			firstErrorAt: null,
			rescuedAt: null,
			rescueStreak: 0,
			directSince: null,
			normalProbeAt: null,
		});
		store.close();

		const checkDb = new DatabaseSync(path);
		const versionAfter = checkDb.prepare('PRAGMA user_version').get() as { user_version: number };
		const legacyRow = checkDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'browser_render_negative_v1'").get();
		checkDb.close();
		expect(versionAfter.user_version).toBe(versionBefore.user_version);
		expect(legacyRow).toBeUndefined();
	});

	test('first_error_at と rescued_at はストアを開き直しても残る', async () => {
		const path = tempDbPath();
		const t0 = Date.now();
		const first = await openStore(path, t0);
		setBrowserRenderNegativeStore(first);

		// 1 回目の取得エラーを記録して開き直す
		expect(recordBrowserRenderFetchError('retry.example.com', t0)).toEqual({ allow: false, reason: 'fetch_error_first' });
		clearBrowserRenderHostStrikes('rescued.example.com', t0);
		clearBrowserRenderNegativeStore(first);
		first.close();
		resetBrowserRenderState();

		const second = await openStore(path, t0 + BROWSER_RENDER_FETCH_ERROR_MIN_INTERVAL_MS);
		setBrowserRenderNegativeStore(second);
		expect(second.get('retry.example.com')?.firstErrorAt).toBe(t0);
		expect(second.get('rescued.example.com')?.rescuedAt).toBe(t0);
		expect(recordBrowserRenderFetchError('retry.example.com', t0 + BROWSER_RENDER_FETCH_ERROR_MIN_INTERVAL_MS - 1)).toEqual({ allow: false, reason: 'fetch_error_interval' });
		expect(recordBrowserRenderFetchError('retry.example.com', t0 + BROWSER_RENDER_FETCH_ERROR_MIN_INTERVAL_MS)).toEqual({ allow: true });
		expect(recordBrowserRenderFetchError('rescued.example.com', t0 + 1000)).toEqual({ allow: true });
	});

	test('prune は first_error_at (7 日以内) や rescued_at (90 日以内) を持つ行を残し、すべて古い行だけ消す', async () => {
		const path = tempDbPath();
		const now = 200 * DAY;
		const old = now - 100 * DAY;
		const initial = await openStore(path, now);
		initial.put('all-old.example.com', { expiresAt: old, strikes: 1, firstErrorAt: old, rescuedAt: old, rescueStreak: 0, directSince: null, normalProbeAt: null }, old);
		initial.put('recent-first.example.com', { expiresAt: old, strikes: 0, firstErrorAt: now - 3 * DAY, rescuedAt: null, rescueStreak: 0, directSince: null, normalProbeAt: null }, old);
		initial.put('recent-rescued.example.com', { expiresAt: old, strikes: 0, firstErrorAt: null, rescuedAt: now - 30 * DAY, rescueStreak: 0, directSince: null, normalProbeAt: null }, old);
		initial.close();

		const reopened = await openStore(path, now);
		expect(reopened.get('all-old.example.com')).toBeNull();
		expect(reopened.get('recent-first.example.com')).not.toBeNull();
		expect(reopened.get('recent-rescued.example.com')).not.toBeNull();
	});

	test('v2 テーブルを v3 へ移行して行を保ち、v2 を削除する', async () => {
		const path = tempDbPath();
		const now = Date.now();
		const rawDb = new DatabaseSync(path);
		rawDb.exec(`CREATE TABLE browser_render_negative_v2 (
			host TEXT PRIMARY KEY,
			expires_at INTEGER NOT NULL,
			strikes INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			first_error_at INTEGER,
			rescued_at INTEGER
		);`);
		const insert = rawDb.prepare(
			'INSERT INTO browser_render_negative_v2 (host, expires_at, strikes, updated_at, first_error_at, rescued_at) VALUES (?, ?, ?, ?, ?, ?)',
		);
		insert.run('neg.example.com', now + DAY, 1, now, null, null);
		insert.run('rescued.example.com', 0, 0, now, null, now - DAY);
		insert.run('first.example.com', 0, 0, now, now - 1000, null);
		rawDb.close();

		const store = await openStore(path, now);
		expect(store.get('neg.example.com')).toEqual({
			expiresAt: now + DAY, strikes: 1, firstErrorAt: null, rescuedAt: null, rescueStreak: 0, directSince: null, normalProbeAt: null,
		});
		expect(store.get('rescued.example.com')).toEqual({
			expiresAt: 0, strikes: 0, firstErrorAt: null, rescuedAt: now - DAY, rescueStreak: 0, directSince: null, normalProbeAt: null,
		});
		expect(store.get('first.example.com')?.firstErrorAt).toBe(now - 1000);
		store.close();

		const checkDb = new DatabaseSync(path);
		const tables = checkDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'browser_render_negative_%'").all()
			.map(r => (r as { name: string }).name);
		checkDb.close();
		expect(tables).toEqual(['browser_render_negative_v3']);
	});

	test('直行の状態はストアを開き直しても残る (再起動を想定)', async () => {
		const path = tempDbPath();
		const t0 = Date.now();
		const first = await openStore(path, t0);
		setBrowserRenderNegativeStore(first);
		recordBrowserRenderRescue('direct.example.com', 'fetch_error', t0);
		recordBrowserRenderRescue('direct.example.com', 'fetch_error', t0 + 1000);
		expect(shouldRenderDirect('direct.example.com', t0 + 2000)).toBe('direct');
		expect(first.get('direct.example.com')).toMatchObject({ rescueStreak: 2, directSince: t0 + 1000, normalProbeAt: null });
		clearBrowserRenderNegativeStore(first);
		first.close();

		resetBrowserRenderState();
		const reopened = await openStore(path, t0 + 3000);
		setBrowserRenderNegativeStore(reopened);
		expect(shouldRenderDirect('direct.example.com', t0 + 3000)).toBe('direct');
		// 通常の経路を先に試した時刻も書き、次に開き直したときに続けて試さない
		const probeAt = t0 + 1000 + DAY;
		expect(shouldRenderDirect('direct.example.com', probeAt)).toBe('probe');
		expect(reopened.get('direct.example.com')?.normalProbeAt).toBe(probeAt);
		resetBrowserRenderState();
		expect(shouldRenderDirect('direct.example.com', probeAt + 1)).toBe('direct');
	});

	test('ストアの読み取りに失敗したときは「行なし」と覚えず、次の要求で読み直す', async () => {
		const store = await openStore(tempDbPath());
		setBrowserRenderNegativeStore(store);
		const t0 = Date.now();
		recordBrowserRenderRescue('flaky.example.com', 'fetch_error', t0);
		recordBrowserRenderRescue('flaky.example.com', 'fetch_error', t0);
		resetBrowserRenderState();

		const spy = vi.spyOn(store, 'lookup').mockReturnValueOnce('error');
		expect(shouldRenderDirect('flaky.example.com', t0 + 1)).toBe('none');
		expect(shouldRenderDirect('flaky.example.com', t0 + 2)).toBe('direct');
		expect(spy).toHaveBeenCalledTimes(2);
	});
});
