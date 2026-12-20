import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { createServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { CacheRecordingState } from '@/utils/domain-strategy-cache.js';
import { scpaping } from '@/utils/got.js';
import { getHedgeSuppressCache, resetHedgeSuppressCache } from '@/utils/hedge-suppress.js';

const FALLBACK_UA = 'CustomFallbackUA/1.0';

interface TraceFile {
	violated: string | null;
	states: Array<{
		action: string[];
	}>;
}

let server: Server;
let baseUrl: string;
let prevAllowPrivateIp: string | undefined;
let rateLimitedRequests = 0;

beforeAll(async () => {
	server = createServer((req, res) => {
		if (req.url === '/rate-limited') {
			rateLimitedRequests++;
			res.writeHead(429, 'Too Many Requests', { 'content-type': 'text/plain; charset=utf-8' });
			res.end('rate limited');
			return;
		}
		const ua = req.headers['user-agent'];
		if (ua !== FALLBACK_UA) {
			res.writeHead(403, 'Forbidden', { 'content-type': 'text/html; charset=utf-8' });
			res.end('<html><head><title>Blocked</title></head><body>403</body></html>');
			return;
		}
		if (req.url === '/dead') {
			res.writeHead(404, 'Not Found', { 'content-type': 'text/html; charset=utf-8' });
			res.end('<html><head><title>Not Found</title></head><body>404</body></html>');
			return;
		}
		if (req.url === '/gone') {
			res.writeHead(410, 'Gone', { 'content-type': 'text/html; charset=utf-8' });
			res.end('<html><head><title>Gone</title></head><body>410</body></html>');
			return;
		}
		if (req.url === '/image.png') {
			res.writeHead(200, 'OK', { 'content-type': 'image/png' });
			res.end('png-bytes');
			return;
		}
		if (req.url === '/good') {
			res.writeHead(200, 'OK', { 'content-type': 'text/html; charset=utf-8' });
			res.end('<html><head><title>Good</title></head><body>ok</body></html>');
			return;
		}
		res.writeHead(404, 'Not Found', { 'content-type': 'text/plain' });
		res.end('missing');
	});
	await new Promise<void>((resolve) => {
		server.listen(0, '127.0.0.1', () => resolve());
	});
	const { port } = server.address() as AddressInfo;
	baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
	await new Promise<void>((resolve, reject) => {
		server.close((err) => {
			if (err) reject(err);
			else resolve();
		});
	});
});

beforeEach(() => {
	prevAllowPrivateIp = process.env.SUMMALY_ALLOW_PRIVATE_IP;
	process.env.SUMMALY_ALLOW_PRIVATE_IP = 'true';
	rateLimitedRequests = 0;
	resetHedgeSuppressCache();
});

afterEach(() => {
	resetHedgeSuppressCache();
	if (prevAllowPrivateIp === undefined) {
		delete process.env.SUMMALY_ALLOW_PRIVATE_IP;
	} else {
		process.env.SUMMALY_ALLOW_PRIVATE_IP = prevAllowPrivateIp;
	}
});

describe('formal: HedgeSuppressCache final-error suppression (HEDGE-SUPPRESS-001)', () => {
	test('control: 初期状態では /good が fallback_ua により取得できる', async () => {
		const res = await scpaping(`${baseUrl}/good`, { fallbackUserAgent: FALLBACK_UA });
		expect(res.$('title').text()).toBe('Good');
		expect(getHedgeSuppressCache().isSuppressed('127.0.0.1')).toBe(false);
	});

	test('regression (TLC 反例): /dead (404) のあともホスト抑制されず /good が取得できる', async () => {
		const tracePath = join(
			import.meta.dirname,
			'..',
			'formal',
			'hedge-suppress-final-error',
			'traces',
			'current-brick.json',
		);
		const trace = JSON.parse(readFileSync(tracePath, 'utf8')) as TraceFile;
		expect(trace.violated).toBe('NoBrickFromDeadUrl');

		const actions = trace.states.slice(1).map(s => s.action[0]);
		expect(actions).toEqual(['FetchDeadUrl', 'FetchValidUrl']);

		// Step 1: FetchDeadUrl (default 403 -> fallback_ua 404 = URL 単位の確定エラー)
		const recState: CacheRecordingState = {};
		await expect(
			scpaping(`${baseUrl}/dead`, { fallbackUserAgent: FALLBACK_UA, _cacheRecording: recState }),
		).rejects.toThrow(/403/);
		expect(getHedgeSuppressCache().isSuppressed('127.0.0.1')).toBe(false);
		expect(recState.hedgeSuppressRegistered).toBeUndefined();

		// Step 2: FetchValidUrl (正常 URL が fallback_ua で取得できる)
		const res = await scpaping(`${baseUrl}/good`, { fallbackUserAgent: FALLBACK_UA });
		expect(res.$('title').text()).toBe('Good');
	});

	test('regression: /gone (410) のあともホスト抑制されず /good が取得できる', async () => {
		const recState: CacheRecordingState = {};
		await expect(
			scpaping(`${baseUrl}/gone`, { fallbackUserAgent: FALLBACK_UA, _cacheRecording: recState }),
		).rejects.toThrow(/403/);
		expect(getHedgeSuppressCache().isSuppressed('127.0.0.1')).toBe(false);
		expect(recState.hedgeSuppressRegistered).toBeUndefined();

		const res = await scpaping(`${baseUrl}/good`, { fallbackUserAgent: FALLBACK_UA });
		expect(res.$('title').text()).toBe('Good');
	});

	test('regression: unsupported_type (image/png) のあともホスト抑制されず /good が取得できる', async () => {
		const recState: CacheRecordingState = {};
		await expect(
			scpaping(`${baseUrl}/image.png`, { fallbackUserAgent: FALLBACK_UA, _cacheRecording: recState }),
		).rejects.toThrow(/403/);
		expect(getHedgeSuppressCache().isSuppressed('127.0.0.1')).toBe(false);
		expect(recState.hedgeSuppressRegistered).toBeUndefined();

		const res = await scpaping(`${baseUrl}/good`, { fallbackUserAgent: FALLBACK_UA });
		expect(res.$('title').text()).toBe('Good');
	});

	test('phase20.3 回帰: 全経路 429 のときはホスト抑制され、次リクエストは champion のみ発火する', async () => {
		const firstRecState: CacheRecordingState = {};
		await expect(
			scpaping(`${baseUrl}/rate-limited`, { fallbackUserAgent: FALLBACK_UA, _cacheRecording: firstRecState }),
		).rejects.toThrow(/429/);
		expect(rateLimitedRequests).toBe(2);
		expect(getHedgeSuppressCache().isSuppressed('127.0.0.1')).toBe(true);
		expect(firstRecState.hedgeSuppressRegistered).toBe(true);
		expect(firstRecState.hedgeSuppressAll429).toBe(true);

		const secondRecState: CacheRecordingState = {};
		await expect(
			scpaping(`${baseUrl}/rate-limited`, { fallbackUserAgent: FALLBACK_UA, _cacheRecording: secondRecState }),
		).rejects.toThrow(/429/);
		expect(rateLimitedRequests).toBe(3);
		expect(secondRecState.hedgeFired).toBe(false);
		expect(secondRecState.hedgeSuppressRegistered).toBeUndefined();
	});
});
