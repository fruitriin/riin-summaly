import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
	SQLITE_CACHE_SCHEMA_VERSION,
	SqliteSummaryCache,
	type SqliteCacheEntry,
} from '@/utils/sqlite-cache.js';

type TestEntry = SqliteCacheEntry<{ title: string; url: string }, { message: string; category: string }>;

function sleep(ms: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, ms));
}

describe('SqliteSummaryCache', () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), 'summaly-sqlite-cache-'));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		rmSync(tempDir, { recursive: true, force: true });
	});

	test('成功エントリを永続化し、再オープン後に HIT して残り TTL を返す', async () => {
		const dbPath = join(tempDir, 'nested', 'cache.sqlite');
		let currentTime = 1_000_000;

		const cache1 = await SqliteSummaryCache.open<TestEntry>({
			path: dbPath,
			now: () => currentTime,
		});
		expect(cache1.isOperational).toBe(true);
		cache1.set('k1', { kind: 'success', value: { title: 'Hello', url: 'https://example.com/' } }, 60_000);
		cache1.close();

		currentTime += 15_000;
		const cache2 = await SqliteSummaryCache.open<TestEntry>({
			path: dbPath,
			now: () => currentTime,
		});
		const hit = cache2.get('k1');
		expect(hit).toEqual({
			entry: { kind: 'success', value: { title: 'Hello', url: 'https://example.com/' } },
			remainingTtlMs: 45_000,
		});
		cache2.close();
	});

	test('遅延バッチ flush がデバウンス後にディスクへ反映され、flush 前も保留キューから読める', async () => {
		const dbPath = join(tempDir, 'debounce.sqlite');
		const cache1 = await SqliteSummaryCache.open<TestEntry>({
			path: dbPath,
			flushDelayMs: 30,
		});
		cache1.set('k-delayed', { kind: 'success', value: { title: 'Delayed', url: 'https://example.com/d' } }, 60_000);

		// flush 前でも保留キューから read-your-own-writes できる
		expect(cache1.get('k-delayed')?.entry).toEqual({
			kind: 'success',
			value: { title: 'Delayed', url: 'https://example.com/d' },
		});

		await sleep(120);

		const cache2 = await SqliteSummaryCache.open<TestEntry>({ path: dbPath });
		expect(cache2.get('k-delayed')?.entry).toEqual({
			kind: 'success',
			value: { title: 'Delayed', url: 'https://example.com/d' },
		});
		cache2.close();
		cache1.close();
	});

	test('expires_at を過ぎたエントリは MISS になり、flush で DB から削除される', async () => {
		const dbPath = join(tempDir, 'expire.sqlite');
		let currentTime = 2_000_000;

		const cache1 = await SqliteSummaryCache.open<TestEntry>({
			path: dbPath,
			now: () => currentTime,
		});
		cache1.set('k-exp', { kind: 'success', value: { title: 'Temp', url: 'https://example.com/t' } }, 10_000);
		cache1.flush();

		currentTime += 10_000;
		expect(cache1.get('k-exp')).toBeNull();
		cache1.flush();
		cache1.close();

		const db = new DatabaseSync(dbPath);
		const row = db.prepare('SELECT COUNT(*) AS cnt FROM summary_cache WHERE cache_key = ?').get('k-exp');
		db.close();
		expect(row?.cnt).toBe(0);
	});

	test('error エントリにも TTL が適用され、再オープン後の HIT と失効が正しく動作する', async () => {
		const dbPath = join(tempDir, 'error.sqlite');
		let currentTime = 3_000_000;

		const cache1 = await SqliteSummaryCache.open<TestEntry>({
			path: dbPath,
			now: () => currentTime,
		});
		cache1.set('k-err', { kind: 'error', error: { message: 'boom', category: 'origin_error' } }, 5_000);
		cache1.close();

		currentTime += 2_000;
		const cache2 = await SqliteSummaryCache.open<TestEntry>({
			path: dbPath,
			now: () => currentTime,
		});
		expect(cache2.get('k-err')).toEqual({
			entry: { kind: 'error', error: { message: 'boom', category: 'origin_error' } },
			remainingTtlMs: 3_000,
		});

		currentTime += 3_000;
		expect(cache2.get('k-err')).toBeNull();
		cache2.close();
	});

	test('ttlMs <= 0 の場合は格納せず、既存の同一キーも無効化する', async () => {
		const dbPath = join(tempDir, 'zero-ttl.sqlite');
		const cache = await SqliteSummaryCache.open<TestEntry>({ path: dbPath });
		cache.set('k-zero', { kind: 'success', value: { title: 'Old', url: 'https://example.com/' } }, 60_000);
		cache.flush();

		cache.set('k-zero', { kind: 'success', value: { title: 'New', url: 'https://example.com/' } }, 0);
		expect(cache.get('k-zero')).toBeNull();
		cache.flush();

		const db = new DatabaseSync(dbPath);
		const row = db.prepare('SELECT COUNT(*) AS cnt FROM summary_cache WHERE cache_key = ?').get('k-zero');
		db.close();
		expect(row?.cnt).toBe(0);
		cache.close();
	});

	test('maxEntries 超過時は期限切れ削除のあと accessed_at が古い順に追い出される', async () => {
		const dbPath = join(tempDir, 'evict.sqlite');
		let currentTime = 4_000_000;

		const cache = await SqliteSummaryCache.open<TestEntry>({
			path: dbPath,
			maxEntries: 2,
			pruneInterval: 1,
			now: () => currentTime,
		});

		cache.set('k-expired', { kind: 'success', value: { title: 'Exp', url: 'https://example.com/e' } }, 50);
		currentTime += 10;
		cache.set('k1', { kind: 'success', value: { title: '1', url: 'https://example.com/1' } }, 60_000);
		currentTime += 10;
		cache.set('k2', { kind: 'success', value: { title: '2', url: 'https://example.com/2' } }, 60_000);
		cache.flush();

		// k-expired は期限切れで先に消え、k1 / k2 が残る
		currentTime += 100;
		expect(cache.get('k1')).not.toBeNull();
		cache.flush();

		// k1 を触ったので k2 が最古になり、k3 挿入で k2 が追い出される
		currentTime += 10;
		cache.set('k3', { kind: 'success', value: { title: '3', url: 'https://example.com/3' } }, 60_000);
		cache.flush();

		expect(cache.get('k-expired')).toBeNull();
		expect(cache.get('k1')).not.toBeNull();
		expect(cache.get('k2')).toBeNull();
		expect(cache.get('k3')).not.toBeNull();
		cache.close();
	});

	test('破損した DB ファイルでは throw せず stderr に 1 回警告して無効化される', async () => {
		const dbPath = join(tempDir, 'corrupt.sqlite');
		writeFileSync(dbPath, 'not a sqlite database file', 'utf8');
		const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

		const cache = await SqliteSummaryCache.open<TestEntry>({ path: dbPath });
		expect(cache.isOperational).toBe(false);
		expect(cache.get('k1')).toBeNull();
		cache.set('k1', { kind: 'success', value: { title: 'A', url: 'https://example.com/' } }, 60_000);
		cache.flush();
		cache.close();

		expect(stderrSpy).toHaveBeenCalledTimes(1);
		expect(String(stderrSpy.mock.calls[0][0])).toContain('[summaly][sqlite-cache]');
	});

	test('書き込み不可パス（親が通常ファイル）でも throw せず警告 1 回で安全にスキップする', async () => {
		const blocker = join(tempDir, 'not-a-dir');
		writeFileSync(blocker, 'file', 'utf8');
		const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

		const cache = await SqliteSummaryCache.open<TestEntry>({ path: join(blocker, 'cache.sqlite') });
		expect(cache.isOperational).toBe(false);
		expect(cache.get('k1')).toBeNull();
		cache.close();

		expect(stderrSpy).toHaveBeenCalledTimes(1);
	});

	test('壊れた JSON payload 行は throw せず MISS になり次回 flush で削除される', async () => {
		const dbPath = join(tempDir, 'bad-json.sqlite');
		const cache = await SqliteSummaryCache.open<TestEntry>({ path: dbPath });
		cache.flush();
		cache.close();

		const db = new DatabaseSync(dbPath);
		db.prepare(
			'INSERT INTO summary_cache (cache_key, kind, payload, expires_at, accessed_at) VALUES (?, ?, ?, ?, ?)',
		).run('k-bad', 'ok', '{invalid-json', Date.now() + 60_000, Date.now());
		db.close();

		const cache2 = await SqliteSummaryCache.open<TestEntry>({ path: dbPath });
		expect(cache2.get('k-bad')).toBeNull();
		cache2.flush();
		cache2.close();

		const verifyDb = new DatabaseSync(dbPath);
		const row = verifyDb.prepare('SELECT COUNT(*) AS cnt FROM summary_cache WHERE cache_key = ?').get('k-bad');
		verifyDb.close();
		expect(row?.cnt).toBe(0);
	});

	test('作成された親ディレクトリは 0700、DB ファイルと既存 -wal / -shm は 0600 になる', async () => {
		const parentDir = join(tempDir, 'private-dir');
		const dbPath = join(parentDir, 'cache.sqlite');

		const cache = await SqliteSummaryCache.open<TestEntry>({ path: dbPath });
		cache.set('k-perm', { kind: 'success', value: { title: 'Perm', url: 'https://example.com/' } }, 60_000);
		cache.flush();

		expect(statSync(parentDir).mode & 0o777).toBe(0o700);
		expect(statSync(dbPath).mode & 0o777).toBe(0o600);
		for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) {
			if (existsSync(sidecar)) {
				expect(statSync(sidecar).mode & 0o777).toBe(0o600);
			}
		}
		cache.close();
	});

	test('user_version が一致しない既存ファイルを開くとテーブルを作り直して中身が空になる', async () => {
		const dbPath = join(tempDir, 'version-mismatch.sqlite');

		const cache1 = await SqliteSummaryCache.open<TestEntry>({ path: dbPath });
		cache1.set('k-old', { kind: 'success', value: { title: 'Old', url: 'https://example.com/old' } }, 60_000);
		cache1.close();

		const raw = new DatabaseSync(dbPath);
		raw.exec('PRAGMA user_version = 999;');
		raw.close();

		const cache2 = await SqliteSummaryCache.open<TestEntry>({ path: dbPath });
		expect(cache2.get('k-old')).toBeNull();
		cache2.set('k-new', { kind: 'success', value: { title: 'New', url: 'https://example.com/new' } }, 60_000);
		cache2.close();

		const verifyDb = new DatabaseSync(dbPath);
		const versionRow = verifyDb.prepare('PRAGMA user_version').get();
		const countRow = verifyDb.prepare('SELECT COUNT(*) AS cnt FROM summary_cache').get();
		verifyDb.close();
		expect(versionRow?.user_version).toBe(SQLITE_CACHE_SCHEMA_VERSION);
		expect(countRow?.cnt).toBe(1);
	});
});
