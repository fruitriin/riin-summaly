/**
 * phase20.3 hedge 負の学習 (勝者なし抑制キャッシュ) のテスト。
 *
 * - unit: HedgeSuppressCache の TTL / LRU evict / clear
 * - 統合: 全経路失敗 → 抑制登録 → 次リクエストで challenger fan-out が skip される /
 *   champion 成功で即解除
 */

import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import fastify, { type FastifyInstance } from 'fastify';
import { summaly } from '@/index.js';
import {
	HedgeSuppressCache,
	getHedgeSuppressCache,
	resetHedgeSuppressCache,
	DEFAULT_HEDGE_SUPPRESS_TTL_MS,
} from '@/utils/hedge-suppress.js';

describe('HedgeSuppressCache (unit)', () => {
	test('register → isSuppressed true、TTL 経過で false + エントリ掃除', () => {
		const cache = new HedgeSuppressCache();
		const t0 = 1_000_000;
		cache.register('example.com', 60_000, false, t0);
		expect(cache.isSuppressed('example.com', t0 + 59_999)).toBe(true);
		expect(cache.isSuppressed('example.com', t0 + 60_000)).toBe(false);
		expect(cache.size).toBe(0); // 失効参照でエントリが掃除される
	});

	test('未登録 host は false', () => {
		const cache = new HedgeSuppressCache();
		expect(cache.isSuppressed('unknown.example')).toBe(false);
	});

	test('clear で即解除', () => {
		const cache = new HedgeSuppressCache();
		const t0 = 1_000_000;
		cache.register('example.com', 60_000, false, t0);
		cache.clear('example.com');
		expect(cache.isSuppressed('example.com', t0 + 1)).toBe(false);
	});

	test('再 register で TTL が更新される (delete → set の挿入順最新化)', () => {
		const cache = new HedgeSuppressCache();
		const t0 = 1_000_000;
		cache.register('example.com', 60_000, false, t0);
		cache.register('example.com', 60_000, false, t0 + 50_000);
		expect(cache.isSuppressed('example.com', t0 + 100_000)).toBe(true); // 新 TTL 基準
	});

	test('maxEntries 超過で最古エントリが evict される (LRU 風)', () => {
		const cache = new HedgeSuppressCache(2);
		const t0 = 1_000_000;
		cache.register('a.example', 60_000, false, t0);
		cache.register('b.example', 60_000, false, t0);
		cache.register('c.example', 60_000, false, t0); // a が evict される
		expect(cache.size).toBe(2);
		expect(cache.isSuppressed('a.example', t0 + 1)).toBe(false);
		expect(cache.isSuppressed('b.example', t0 + 1)).toBe(true);
		expect(cache.isSuppressed('c.example', t0 + 1)).toBe(true);
	});

	test('デフォルト TTL 定数は 1 時間', () => {
		expect(DEFAULT_HEDGE_SUPPRESS_TTL_MS).toBe(3_600_000);
	});

	test('ttlMs <= 0 や NaN は抑制登録せず、Infinity は無期限抑制として扱う', () => {
		const cache = new HedgeSuppressCache();
		const t0 = 1_000_000;
		cache.register('zero.example', 0, false, t0);
		cache.register('neg.example', -100, false, t0);
		cache.register('nan.example', Number.NaN, false, t0);
		expect(cache.size).toBe(0);

		cache.register('inf.example', Number.POSITIVE_INFINITY, false, t0);
		expect(cache.isSuppressed('inf.example', t0 + 1e12)).toBe(true);
	});
});

describe('hedge 抑制の scpaping 統合', () => {
	const port = 3063; // 既存テストのポート (3060/3061) と衝突しない値
	const host = `http://localhost:${port}`;
	let app: FastifyInstance | null = null;

	beforeEach(() => {
		process.env.SUMMALY_ALLOW_PRIVATE_IP = 'true';
		resetHedgeSuppressCache();
	});

	afterEach(async () => {
		process.env.SUMMALY_ALLOW_PRIVATE_IP = 'false';
		resetHedgeSuppressCache();
		if (app != null) {
			await app.close();
			app = null;
		}
	});

	// 常時 403 のサーバ + fallbackUserAgent 有効で default / fallback_ua の 2 経路が実発火する構成
	// (proxy / curl_cffi は gate_failed)。403 = bot_blocked は final error ではないため、
	// champion 失敗後に challengers が発火する。
	// 注: `hedgedThresholdMs: 0` にすると threshold が champion 決着より先に来て
	// isFinalError の hedge skip 経路を通らなくなるため、デフォルト閾値のままにする
	const failingOpts = {
		followRedirects: false,
		fallbackUserAgent: 'TestFallbackBot/1.0',
	};

	test('全経路失敗 → 抑制登録 → 次リクエストは champion のみ発火', async () => {
		app = fastify();
		let requestCount = 0;
		app.get('/', (_req, reply) => {
			requestCount++;
			return reply.status(403).send('blocked');
		});
		await app.listen({ port });

		// 1 回目: default + fallback_ua の 2 経路が発火して全滅 → 抑制登録
		await expect(summaly(host, failingOpts)).rejects.toThrow();
		expect(requestCount).toBe(2);
		expect(getHedgeSuppressCache().isSuppressed('localhost')).toBe(true);

		// 2 回目: 抑制中 → champion (default) のみ発火 (+1)
		await expect(summaly(host, failingOpts)).rejects.toThrow();
		expect(requestCount).toBe(3);

		// 抑制中の失敗では TTL 延長のための再登録はされない (エントリは残っている)
		expect(getHedgeSuppressCache().isSuppressed('localhost')).toBe(true);
	});

	test('champion 成功で抑制が即解除される (復活の自動検知)', async () => {
		app = fastify();
		let blocked = true;
		app.get('/', (_req, reply) => {
			if (blocked) return reply.status(403).send('blocked');
			reply.header('content-type', 'text/html');
			return reply.send('<html><head><title>revived</title></head></html>');
		});
		await app.listen({ port });

		await expect(summaly(host, failingOpts)).rejects.toThrow();
		expect(getHedgeSuppressCache().isSuppressed('localhost')).toBe(true);

		// サイト復活 → 抑制中でも champion は発火するため成功し、抑制が解除される
		blocked = false;
		const result = await summaly(host, failingOpts);
		expect(result.title).toBe('revived');
		expect(getHedgeSuppressCache().isSuppressed('localhost')).toBe(false);
	});

	test('全経路 429 → 抑制登録 + hedgeSuppressAll429 が観測される (skeb.jp 型 rate limit)', async () => {
		app = fastify();
		app.get('/', (_req, reply) => reply.status(429).send('rate limited'));
		await app.listen({ port });

		// summaly() は呼出側提供の _cacheRecording を共有する (phase18.1) ため、ここから観測する
		const recState: import('@/utils/domain-strategy-cache.js').CacheRecordingState = {};
		await expect(summaly(host, { ...failingOpts, _cacheRecording: recState })).rejects.toThrow();

		expect(getHedgeSuppressCache().isSuppressed('localhost')).toBe(true);
		expect(recState.hedgeSuppressRegistered).toBe(true);
		// default / fallback_ua とも `429 ...` message の StatusError → all429 = true
		expect(recState.hedgeSuppressAll429).toBe(true);
	});

	test('混在失敗 (429 + 403) では hedgeSuppressAll429 は false', async () => {
		app = fastify();
		let first = true;
		app.get('/', (_req, reply) => {
			// 1 経路目 (champion default) は 403、2 経路目 (fallback_ua) は 429
			const status = first ? 403 : 429;
			first = false;
			return reply.status(status).send('blocked');
		});
		await app.listen({ port });

		const recState: import('@/utils/domain-strategy-cache.js').CacheRecordingState = {};
		await expect(summaly(host, { ...failingOpts, _cacheRecording: recState })).rejects.toThrow();

		expect(recState.hedgeSuppressRegistered).toBe(true);
		expect(recState.hedgeSuppressAll429).toBe(false);
	});

	test('champion の確定エラー (404) では hedge が発火せず抑制登録もされない', async () => {
		app = fastify();
		app.get('/', (_req, reply) => reply.status(404).send('not found'));
		await app.listen({ port });

		await expect(summaly(host, failingOpts)).rejects.toThrow();
		// not_found は isFinalError → hedge fire skip → 全経路失敗の証拠が無いので登録しない
		expect(getHedgeSuppressCache().isSuppressed('localhost')).toBe(false);
	});
});
