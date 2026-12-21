import http, { type Server } from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import fastify, { type FastifyBaseLogger } from 'fastify';
import { parseGeneral } from '@/general.js';
import summalyPlugin, { shouldRenderAfterFetchError, summaly } from '@/index.js';
import type { CacheRecordingState } from '@/utils/domain-strategy-cache.js';
import {
	BROWSER_RENDER_FETCH_ERROR_MIN_INTERVAL_MS,
	BROWSER_RENDER_FETCH_ERROR_FIRST_UNRESCUABLE_TTL_MS,
	BROWSER_RENDER_FETCH_ERROR_WINDOW_MS,
	DEFAULT_BROWSER_RENDER_FAILURE_NEGATIVE_TTL_MS,
	DEFAULT_BROWSER_RENDER_MAX_RESPONSE_BYTES,
	MAX_BROWSER_RENDER_QUEUE_DEPTH,
	clearBrowserRenderHostStrikes,
	fetchBrowserRenderHead,
	getBrowserRenderDailyUsage,
	isBrowserRenderHostNegative,
	isPublicIpAddress,
	markBrowserRenderHostNegative,
	markBrowserRenderHostUnrescuable,
	BROWSER_RENDER_DIRECT_PROBE_INTERVAL_MS,
	recordBrowserRenderFetchError,
	recordBrowserRenderNormalSuccess,
	recordBrowserRenderRescue,
	setBrowserRenderNegativeStore,
	clearBrowserRenderNegativeStore,
	shouldRenderDirect,
	resetBrowserRenderState,
	resolveBrowserRenderSecret,
	resolveFetchErrorLimitMs,
	validateBrowserRenderTargetUrl,
	withBrowserRenderHostLock,
	type BrowserRenderConfig,
	type BrowserRenderFailureLog,
} from '@/utils/browser-render-fallback.js';
import { HedgedRaceAllFailedError } from '@/utils/hedged-fetch.js';
import { BrowserRenderNegativeStore } from '@/utils/browser-render-negative-store.js';
import { StatusError } from '@/utils/status-error.js';

vi.mock('@/general.js', { spy: true });

const SECRET = 'browser-render-test-secret';

function createLocalhostCert(): { key: Buffer; cert: string } {
	const dir = mkdtempSync(join(tmpdir(), 'br-tls-'));
	const keyPath = join(dir, 'key.pem');
	const certPath = join(dir, 'cert.pem');
	try {
		execFileSync(
			'openssl',
			[
				'req', '-x509', '-newkey', 'rsa:2048',
				'-keyout', keyPath, '-out', certPath,
				'-days', '1', '-nodes',
				'-subj', '/CN=127.0.0.1',
				'-addext', 'subjectAltName=IP:127.0.0.1',
			],
			{ stdio: 'ignore' },
		);
		return { key: readFileSync(keyPath), cert: readFileSync(certPath, 'utf8') };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function makeConfig(url: string, overrides?: Partial<BrowserRenderConfig>): BrowserRenderConfig {
	return {
		enabled: true,
		url,
		secret: SECRET,
		timeoutMs: 5000,
		dailyBrowserSeconds: 480,
		...overrides,
	};
}

function readRequestBody(req: http.IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		req.on('data', (chunk: Buffer) => chunks.push(chunk));
		req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
		req.on('error', reject);
	});
}

function readTargetUrlFromBody(rawBody: string): string {
	const parsed = JSON.parse(rawBody) as { url?: unknown };
	return typeof parsed.url === 'string' ? parsed.url : '';
}

function verifyHmacRequest(req: http.IncomingMessage, rawBody: string, secret = SECRET): { ok: boolean; targetUrl: string | null } {
	const sig = req.headers['x-summaly-sig'];
	const ts = req.headers['x-summaly-ts'];
	const contentType = req.headers['content-type'];
	const contentLength = req.headers['content-length'];
	let targetUrl: string | null = null;
	try {
		const parsed = JSON.parse(rawBody) as { url?: unknown };
		if (typeof parsed.url === 'string') targetUrl = parsed.url;
	} catch {
		return { ok: false, targetUrl: null };
	}
	if (
		req.method !== 'POST'
		|| req.url !== '/render'
		|| contentType !== 'application/json'
		|| contentLength !== String(Buffer.byteLength(rawBody, 'utf8'))
		|| targetUrl === null
		|| typeof sig !== 'string'
		|| typeof ts !== 'string'
	) {
		return { ok: false, targetUrl };
	}
	const expected = createHmac('sha256', secret).update(`${ts}\n${rawBody}`).digest('hex');
	return { ok: sig === expected, targetUrl };
}

describe('browser-render-fallback helpers', () => {
	const origSecret = process.env.SUMMALY_BROWSER_RENDER_SECRET;
	const origAllowPrivate = process.env.SUMMALY_ALLOW_PRIVATE_IP;

	afterEach(() => {
		resetBrowserRenderState();
		if (origSecret === undefined) delete process.env.SUMMALY_BROWSER_RENDER_SECRET;
		else process.env.SUMMALY_BROWSER_RENDER_SECRET = origSecret;
		if (origAllowPrivate === undefined) delete process.env.SUMMALY_ALLOW_PRIVATE_IP;
		else process.env.SUMMALY_ALLOW_PRIVATE_IP = origAllowPrivate;
	});

	test('resolveBrowserRenderSecret は環境変数を TOML secret より優先する', () => {
		delete process.env.SUMMALY_BROWSER_RENDER_SECRET;
		expect(resolveBrowserRenderSecret('toml-secret')).toBe('toml-secret');
		expect(resolveBrowserRenderSecret(undefined)).toBe('');

		process.env.SUMMALY_BROWSER_RENDER_SECRET = 'env-secret';
		expect(resolveBrowserRenderSecret('toml-secret')).toBe('env-secret');
	});

	test('isPublicIpAddress と validateBrowserRenderTargetUrl が危険な URL/IP を拒否する', () => {
		delete process.env.SUMMALY_ALLOW_PRIVATE_IP;

		expect(isPublicIpAddress('93.184.216.34')).toBe(true);
		expect(isPublicIpAddress('127.0.0.1')).toBe(false);
		expect(isPublicIpAddress('10.0.0.1')).toBe(false);
		expect(isPublicIpAddress('100.64.0.1')).toBe(false);
		expect(isPublicIpAddress('192.168.1.1')).toBe(false);
		expect(isPublicIpAddress('::1')).toBe(false);
		expect(isPublicIpAddress('::7f00:1')).toBe(false);
		expect(isPublicIpAddress('fc00::1')).toBe(false);
		expect(isPublicIpAddress('fec0::1')).toBe(false);
		expect(isPublicIpAddress('2001:10::1')).toBe(false);
		expect(isPublicIpAddress('2001:20::1')).toBe(false);
		expect(isPublicIpAddress('192.88.99.1')).toBe(false);
		expect(isPublicIpAddress('::ffff:127.0.0.1')).toBe(false);
		expect(isPublicIpAddress('64:ff9b::c0a8:101')).toBe(false);
		expect(isPublicIpAddress('64:ff9b:1::1')).toBe(false);

		expect(validateBrowserRenderTargetUrl('https://example.com/item')?.href).toBe('https://example.com/item');
		expect(validateBrowserRenderTargetUrl('http://example.com/item')).toBeNull();
		expect(validateBrowserRenderTargetUrl('https://user:pass@example.com/item')).toBeNull();
		expect(validateBrowserRenderTargetUrl('https://localhost/')).toBeNull();
		expect(validateBrowserRenderTargetUrl('https://internal.local/')).toBeNull();
		expect(validateBrowserRenderTargetUrl('https://127.0.0.1/')).toBeNull();
		expect(validateBrowserRenderTargetUrl('https://10.0.0.5/')).toBeNull();
		expect(validateBrowserRenderTargetUrl('https://[64:ff9b::c0a8:101]/')).toBeNull();
	});

	test('host 単位一時ネガティブキャッシュが既定 10 分後に失効する', () => {
		const t0 = Date.parse('2026-05-01T00:00:00Z');
		expect(isBrowserRenderHostNegative('spa.example.com', t0)).toBe(false);
		markBrowserRenderHostNegative('SPA.EXAMPLE.COM', t0);
		expect(isBrowserRenderHostNegative('spa.example.com', t0 + 1000)).toBe(true);
		expect(isBrowserRenderHostNegative('spa.example.com', t0 + DEFAULT_BROWSER_RENDER_FAILURE_NEGATIVE_TTL_MS - 1)).toBe(true);
		expect(isBrowserRenderHostNegative('spa.example.com', t0 + DEFAULT_BROWSER_RENDER_FAILURE_NEGATIVE_TTL_MS)).toBe(false);
	});

	test('shouldRenderAfterFetchError: 許可リストと HedgedRaceAllFailedError の多数決・同数判定', () => {
		// 単体エラー
		expect(shouldRenderAfterFetchError(new StatusError('403 Forbidden', 403, 'Forbidden'))).toBe(true);
		expect(shouldRenderAfterFetchError(new Error('Request timed out after 5000ms'))).toBe(true);
		// 本番のニトリで出た curl_cffi の低速打ち切り (curl 28)
		expect(shouldRenderAfterFetchError(new Error(
			'curl_cffi (network): Failed to perform, curl: (28) Operation too slow. Less than 1 bytes/sec transferred the last 20 seconds.',
		))).toBe(true);
		expect(shouldRenderAfterFetchError(new Error('socket hang up'))).toBe(true);

		expect(shouldRenderAfterFetchError(new StatusError('429 Too Many Requests', 429, 'Too Many Requests'))).toBe(false);
		expect(shouldRenderAfterFetchError(new Error('getaddrinfo ENOTFOUND example.com'))).toBe(false);
		expect(shouldRenderAfterFetchError(new StatusError('503 Service Unavailable', 503, 'Service Unavailable'))).toBe(false);
		expect(shouldRenderAfterFetchError(new StatusError('404 Not Found', 404, 'Not Found'))).toBe(false);
		expect(shouldRenderAfterFetchError(new StatusError('410 Gone', 410, 'Gone'))).toBe(false);
		expect(shouldRenderAfterFetchError(new Error('Private IP rejected 127.0.0.1'))).toBe(false);
		expect(shouldRenderAfterFetchError(new Error('something unexpected'))).toBe(false);

		const race = (...errors: Error[]) => new HedgedRaceAllFailedError(
			errors.map((error, i) => ({ strategy: (['default', 'fallback_ua', 'proxy', 'curl_cffi'] as const)[i], error })),
		);

		// 確定的な失敗が 1 つでもあれば不可
		expect(shouldRenderAfterFetchError(race(
			new StatusError('403 Forbidden', 403, 'Forbidden'),
			new StatusError('404 Not Found', 404, 'Not Found'),
		))).toBe(false);
		// 多数決で許可
		expect(shouldRenderAfterFetchError(race(
			new StatusError('403 Forbidden', 403, 'Forbidden'),
			new StatusError('403 Forbidden', 403, 'Forbidden'),
			new StatusError('429 Too Many Requests', 429, 'Too Many Requests'),
		))).toBe(true);
		// 多数決で除外
		expect(shouldRenderAfterFetchError(race(
			new Error('getaddrinfo ENOTFOUND example.com'),
			new Error('getaddrinfo EAI_AGAIN example.com'),
			new Error('Request timed out'),
		))).toBe(false);
		// 同数で両方許可
		expect(shouldRenderAfterFetchError(race(
			new StatusError('403 Forbidden', 403, 'Forbidden'),
			new Error('Request timed out'),
		))).toBe(true);
		// 同数で片方が非許可
		expect(shouldRenderAfterFetchError(race(
			new StatusError('403 Forbidden', 403, 'Forbidden'),
			new StatusError('429 Too Many Requests', 429, 'Too Many Requests'),
		))).toBe(false);
		expect(shouldRenderAfterFetchError(race(
			new Error('Request timed out'),
			new Error('getaddrinfo ENOTFOUND example.com'),
		))).toBe(false);
	});

	test('recordBrowserRenderFetchError: 10 分間隔の 2 回目判定・上書き防止・7 日失効・救済済みバイパス', () => {
		const DAY = 24 * 60 * 60 * 1000;
		const t0 = Date.parse('2026-05-01T00:00:00Z');

		// 1 回目は fetch_error_first。10 分未満の連続失敗で firstErrorAt は上書きされない
		expect(recordBrowserRenderFetchError('new.example.com', t0)).toEqual({ allow: false, reason: 'fetch_error_first' });
		expect(recordBrowserRenderFetchError('new.example.com', t0 + 5 * 60 * 1000)).toEqual({ allow: false, reason: 'fetch_error_interval' });
		expect(recordBrowserRenderFetchError('new.example.com', t0 + BROWSER_RENDER_FETCH_ERROR_MIN_INTERVAL_MS - 1)).toEqual({ allow: false, reason: 'fetch_error_interval' });
		// 最初の失敗から 10 分経過していれば許可 (5 分時点から 5 分しか経っていなくても許可)
		expect(recordBrowserRenderFetchError('new.example.com', t0 + BROWSER_RENDER_FETCH_ERROR_MIN_INTERVAL_MS)).toEqual({ allow: true });

		// 7 日で失効して新しい 1 回目として数え直す
		const tExpired = t0 + BROWSER_RENDER_FETCH_ERROR_WINDOW_MS;
		expect(recordBrowserRenderFetchError('new.example.com', tExpired)).toEqual({ allow: false, reason: 'fetch_error_first' });
		expect(recordBrowserRenderFetchError('new.example.com', tExpired + BROWSER_RENDER_FETCH_ERROR_MIN_INTERVAL_MS - 1)).toEqual({ allow: false, reason: 'fetch_error_interval' });
		expect(recordBrowserRenderFetchError('new.example.com', tExpired + BROWSER_RENDER_FETCH_ERROR_MIN_INTERVAL_MS)).toEqual({ allow: true });

		// 救済済みホストは 1 回目から許可。後から救えなくなったら段階的 TTL (1d → 4d) が効く
		clearBrowserRenderHostStrikes('saved.example.com', t0);
		expect(recordBrowserRenderFetchError('saved.example.com', t0 + 1000)).toEqual({ allow: true });
		expect(markBrowserRenderHostUnrescuable('saved.example.com', t0 + 1000)).toBe(DAY);
		expect(recordBrowserRenderFetchError('saved.example.com', t0 + 2000)).toEqual({ allow: false, reason: 'negative_host' });
		expect(recordBrowserRenderFetchError('saved.example.com', t0 + 1000 + DAY)).toEqual({ allow: true });
		expect(markBrowserRenderHostUnrescuable('saved.example.com', t0 + 1000 + DAY)).toBe(4 * DAY);
	});

	test('resolveFetchErrorLimitMs: NaN / 負数 / Infinity は既定値に倒し、0 は 0 のまま', () => {
		const base = makeConfig('https://worker.example', { dailyBrowserSeconds: 480 });
		expect(resolveFetchErrorLimitMs({ ...base, fetchErrorDailyBrowserSeconds: 0 })).toBe(0);
		expect(resolveFetchErrorLimitMs({ ...base, fetchErrorDailyBrowserSeconds: Number.NaN })).toBe(180_000);
		expect(resolveFetchErrorLimitMs({ ...base, fetchErrorDailyBrowserSeconds: -10 })).toBe(180_000);
		expect(resolveFetchErrorLimitMs({ ...base, fetchErrorDailyBrowserSeconds: Number.POSITIVE_INFINITY })).toBe(180_000);
		expect(resolveFetchErrorLimitMs({ ...base, fetchErrorDailyBrowserSeconds: Number.NEGATIVE_INFINITY })).toBe(180_000);
		expect(resolveFetchErrorLimitMs({ ...base, dailyBrowserSeconds: 60, fetchErrorDailyBrowserSeconds: Number.NaN })).toBe(60_000);
	});
});

describe('fetchBrowserRenderHead & summaly integration', () => {
	const servers: Server[] = [];
	const origCas = tls.getCACertificates('default');
	const origAllowPrivate = process.env.SUMMALY_ALLOW_PRIVATE_IP;
	let tlsCreds: { key: Buffer; cert: string };

	beforeAll(() => {
		tlsCreds = createLocalhostCert();
		tls.setDefaultCACertificates([...origCas, tlsCreds.cert]);
	});

	afterAll(() => {
		tls.setDefaultCACertificates(origCas);
	});

	afterEach(async () => {
		resetBrowserRenderState();
		if (origAllowPrivate === undefined) delete process.env.SUMMALY_ALLOW_PRIVATE_IP;
		else process.env.SUMMALY_ALLOW_PRIVATE_IP = origAllowPrivate;
		for (const s of servers.splice(0)) {
			await new Promise<void>(resolve => s.close(() => resolve()));
		}
	});

	function listenHttp(handler: http.RequestListener): Promise<string> {
		const server = http.createServer(handler);
		servers.push(server);
		return new Promise((resolve) => {
			server.listen(0, '127.0.0.1', () => {
				const addr = server.address() as AddressInfo;
				resolve(`http://127.0.0.1:${addr.port}`);
			});
		});
	}

	function listenHttps(handler: http.RequestListener): Promise<string> {
		const server = https.createServer({ key: tlsCreds.key, cert: tlsCreds.cert }, handler);
		servers.push(server);
		return new Promise((resolve) => {
			server.listen(0, '127.0.0.1', () => {
				const addr = server.address() as AddressInfo;
				resolve(`https://127.0.0.1:${addr.port}`);
			});
		});
	}

	test('HMAC 署名が正しく送られ、非 https / userinfo / private IP は送信前にスキップし、リクエスト URL・ヘッダーに対象 URL を含めない', async () => {
		let hits = 0;
		let hmacOk = false;
		let seenMethod: string | undefined;
		let seenReqUrl: string | undefined;
		let seenHeaders: http.IncomingHttpHeaders = {};
		let seenRawBody = '';
		const workerUrl = await listenHttp((req, res) => {
			hits++;
			seenMethod = req.method;
			seenReqUrl = req.url;
			seenHeaders = req.headers;
			void readRequestBody(req).then((rawBody) => {
				seenRawBody = rawBody;
				hmacOk = verifyHmacRequest(req, rawBody).ok;
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({
					status: 200,
					final_url: readTargetUrlFromBody(rawBody),
					head_html: '<head><title>OK</title></head>',
					browser_ms: 1200,
				}));
			});
		});

		delete process.env.SUMMALY_ALLOW_PRIVATE_IP;
		const cfg = makeConfig(workerUrl);

		expect(await fetchBrowserRenderHead('http://example.com/', cfg, { skipDnsCheck: true })).toBeNull();
		expect(await fetchBrowserRenderHead('https://user:pw@example.com/', cfg, { skipDnsCheck: true })).toBeNull();
		expect(await fetchBrowserRenderHead('https://127.0.0.1/', cfg, { skipDnsCheck: true })).toBeNull();
		expect(await fetchBrowserRenderHead('https://localhost/', cfg, { skipDnsCheck: true })).toBeNull();
		expect(hits).toBe(0);

		const targetUrl = 'https://example.com/user/profile?token=secret-param-xyz&id=42';
		const res = await fetchBrowserRenderHead(targetUrl, cfg, { skipDnsCheck: true });
		expect(hits).toBe(1);
		expect(hmacOk).toBe(true);
		expect(seenMethod).toBe('POST');
		expect(seenReqUrl).toBe('/render');
		expect(readTargetUrlFromBody(seenRawBody)).toBe(targetUrl);
		const forbidden = [targetUrl, encodeURIComponent(targetUrl), 'secret-param-xyz', 'example.com'];
		for (const needle of forbidden) {
			expect(seenReqUrl ?? '').not.toContain(needle);
			for (const [key, val] of Object.entries(seenHeaders)) {
				expect(key).not.toContain(needle);
				expect(Array.isArray(val) ? val.join(',') : (val ?? '')).not.toContain(needle);
			}
		}
		expect(res?.headHtml).toContain('<title>OK</title>');
		expect(res?.browserMs).toBe(1200);
	});

	test('直列化と同一 URL の in-flight 共有が機能する', async () => {
		let active = 0;
		let maxActive = 0;
		let hits = 0;
		const seenUrls: string[] = [];

		const workerUrl = await listenHttp((req, res) => {
			hits++;
			active++;
			maxActive = Math.max(maxActive, active);
			void readRequestBody(req).then((rawBody) => {
				const target = readTargetUrlFromBody(rawBody);
				seenUrls.push(target);
				setTimeout(() => {
					active--;
					res.writeHead(200, { 'content-type': 'application/json' });
					res.end(JSON.stringify({
						status: 200,
						final_url: target,
						head_html: '<head><title>Serial</title></head>',
						browser_ms: 100,
					}));
				}, 40);
			});
		});

		const cfg = makeConfig(workerUrl);
		const same = await Promise.all([
			fetchBrowserRenderHead('https://example.com/same', cfg, { skipDnsCheck: true }),
			fetchBrowserRenderHead('https://example.com/same', cfg, { skipDnsCheck: true }),
			fetchBrowserRenderHead('https://example.com/same', cfg, { skipDnsCheck: true }),
		]);
		expect(same.every(r => r?.headHtml.includes('Serial'))).toBe(true);
		expect(hits).toBe(1);

		const diff = await Promise.all([
			fetchBrowserRenderHead('https://example.com/one', cfg, { skipDnsCheck: true }),
			fetchBrowserRenderHead('https://example.com/two', cfg, { skipDnsCheck: true }),
		]);
		expect(diff.every(r => r?.headHtml.includes('Serial'))).toBe(true);
		expect(hits).toBe(3);
		expect(maxActive).toBe(1);
		expect(seenUrls).toEqual([
			'https://example.com/same',
			'https://example.com/one',
			'https://example.com/two',
		]);
	});

	test('ローカル日次上限と UTC 日付切替リセットが機能する', async () => {
		let hits = 0;
		const workerUrl = await listenHttp((_req, res) => {
			hits++;
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({
				status: 200,
				final_url: 'https://example.com/a',
				head_html: '<head><title>A</title></head>',
				browser_ms: 3000,
			}));
		});

		let fakeNow = Date.parse('2026-05-10T23:59:00Z');
		const cfg = makeConfig(workerUrl, { dailyBrowserSeconds: 5 });

		expect(await fetchBrowserRenderHead('https://example.com/1', cfg, { now: () => fakeNow, skipDnsCheck: true })).not.toBeNull();
		expect(await fetchBrowserRenderHead('https://example.com/2', cfg, { now: () => fakeNow, skipDnsCheck: true })).not.toBeNull();
		expect(getBrowserRenderDailyUsage(fakeNow).usedMs).toBe(6000);
		// 上限到達後は Worker を叩かずにスキップ
		expect(await fetchBrowserRenderHead('https://example.com/3', cfg, { now: () => fakeNow, skipDnsCheck: true })).toBeNull();
		expect(hits).toBe(2);

		// UTC 0 時を超えたらリセット
		fakeNow = Date.parse('2026-05-11T00:01:00Z');
		expect(await fetchBrowserRenderHead('https://example.com/4', cfg, { now: () => fakeNow, skipDnsCheck: true })).not.toBeNull();
		expect(hits).toBe(3);
	});

	test('429 の daily_limit_exceeded と rate_limited を区別して静かにスキップする', async () => {
		let mode: 'rate' | 'daily' | 'ok' = 'rate';
		let hits = 0;
		const workerUrl = await listenHttp((_req, res) => {
			hits++;
			if (mode === 'rate') {
				res.writeHead(429, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ error: 'rate_limited', retry_after_sec: 10 }));
				return;
			}
			if (mode === 'daily') {
				res.writeHead(429, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ error: 'daily_limit_exceeded' }));
				return;
			}
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({
				status: 200,
				final_url: 'https://example.com/ok',
				head_html: '<head><title>Recovered</title></head>',
				browser_ms: 500,
			}));
		});

		let fakeNow = Date.parse('2026-05-10T12:00:00Z');
		const cfg = makeConfig(workerUrl);

		expect(await fetchBrowserRenderHead('https://example.com/r1', cfg, { now: () => fakeNow, skipDnsCheck: true })).toBeNull();
		expect(hits).toBe(1);
		// クールダウン中はスキップ
		fakeNow += 5_000;
		expect(await fetchBrowserRenderHead('https://example.com/r2', cfg, { now: () => fakeNow, skipDnsCheck: true })).toBeNull();
		expect(hits).toBe(1);
		// クールダウン経過後は再開
		fakeNow += 6_000;
		mode = 'daily';
		expect(await fetchBrowserRenderHead('https://example.com/d1', cfg, { now: () => fakeNow, skipDnsCheck: true })).toBeNull();
		expect(hits).toBe(2);
		// daily_limit_exceeded 後は同日内ずっとスキップ
		fakeNow += 60_000;
		mode = 'ok';
		expect(await fetchBrowserRenderHead('https://example.com/d2', cfg, { now: () => fakeNow, skipDnsCheck: true })).toBeNull();
		expect(hits).toBe(2);
		// 翌 UTC 日なら再開
		fakeNow = Date.parse('2026-05-11T00:00:01Z');
		const res = await fetchBrowserRenderHead('https://example.com/d3', cfg, { now: () => fakeNow, skipDnsCheck: true });
		expect(res?.headHtml).toContain('Recovered');
		expect(hits).toBe(3);
	});

	test('maxSize を超える Worker 応答は静かに null を返す', async () => {
		const workerUrl = await listenHttp((_req, res) => {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({
				status: 200,
				final_url: 'https://example.com/huge',
				head_html: 'x'.repeat(DEFAULT_BROWSER_RENDER_MAX_RESPONSE_BYTES + 1024),
				browser_ms: 100,
			}));
		});
		const cfg = makeConfig(workerUrl);
		expect(await fetchBrowserRenderHead('https://example.com/huge', cfg, { skipDnsCheck: true })).toBeNull();
	});

	test('キュー待ち上限・キュー深さ上限・DNS タイムアウトで全体待ち時間を制限する', async () => {
		let hits = 0;
		const workerUrl = await listenHttp((req, res) => {
			hits++;
			void readRequestBody(req).then((rawBody) => {
				const target = readTargetUrlFromBody(rawBody);
				setTimeout(() => {
					res.writeHead(200, { 'content-type': 'application/json' });
					res.end(JSON.stringify({
						status: 200,
						final_url: target,
						head_html: '<head><title>Slow</title></head>',
						browser_ms: 100,
					}));
				}, 120);
			});
		});

		const logs: BrowserRenderFailureLog[] = [];
		const cfg = makeConfig(workerUrl, { timeoutMs: 2000 });
		const [r1, r2, r3, r4] = await Promise.all([
			fetchBrowserRenderHead('https://a.example.com/1', cfg, { skipDnsCheck: true, maxQueueWaitMs: 50, onFailureLog: l => logs.push(l) }),
			fetchBrowserRenderHead('https://b.example.com/2', cfg, { skipDnsCheck: true, maxQueueWaitMs: 50, onFailureLog: l => logs.push(l) }),
			fetchBrowserRenderHead('https://c.example.com/3', cfg, { skipDnsCheck: true, maxQueueWaitMs: 50, onFailureLog: l => logs.push(l) }),
			fetchBrowserRenderHead('https://d.example.com/4', cfg, { skipDnsCheck: true, maxQueueWaitMs: 50, onFailureLog: l => logs.push(l) }),
		]);
		expect(r1?.headHtml).toContain('Slow');
		expect(r2).toBeNull();
		expect(r3).toBeNull();
		expect(r4).toBeNull();
		expect(hits).toBe(1);
		expect(logs.some(l => l.reason === 'queue_wait_timeout')).toBe(true);
		expect(logs.some(l => l.reason === 'queue_full')).toBe(true);

		// DNS 解決がタイムアウトした場合は Worker を呼ばず null
		delete process.env.SUMMALY_ALLOW_PRIVATE_IP;
		const dnsLogs: BrowserRenderFailureLog[] = [];
		const start = Date.now();
		const dnsRes = await fetchBrowserRenderHead('https://dns-slow.example.com/', makeConfig(workerUrl, { timeoutMs: 1000 }), {
			dnsTimeoutMs: 60,
			dnsLookup: () => new Promise(() => {}),
			onFailureLog: l => dnsLogs.push(l),
		});
		expect(dnsRes).toBeNull();
		expect(Date.now() - start).toBeLessThan(500);
		expect(dnsLogs.some(l => l.reason === 'dns_timeout')).toBe(true);
		expect(hits).toBe(1);
	});

	test('502/403/不正 final_url は 10 分ネガティブキャッシュし、429 rate_limited は host キャッシュしない（ログに secret を含まない）', async () => {
		let mode: '502' | '403' | 'bad-final' | '429' = '502';
		let hits = 0;
		const logs: BrowserRenderFailureLog[] = [];
		const workerUrl = await listenHttp((_req, res) => {
			hits++;
			if (mode === '502') {
				res.writeHead(502, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ error: 'browser_render_failed' }));
				return;
			}
			if (mode === '403') {
				res.writeHead(403, { 'content-type': 'text/plain' });
				res.end('forbidden');
				return;
			}
			if (mode === 'bad-final') {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({
					status: 200,
					final_url: 'http://internal.example/',
					head_html: '<head><title>Bad</title></head>',
					browser_ms: 100,
				}));
				return;
			}
			res.writeHead(429, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ error: 'rate_limited', retry_after_sec: 10 }));
		});

		const cfg = makeConfig(workerUrl);
		const t0 = Date.parse('2026-05-10T10:00:00Z');

		expect(await fetchBrowserRenderHead('https://fail502.example.com/', cfg, { now: () => t0, skipDnsCheck: true, onFailureLog: l => logs.push(l) })).toBeNull();
		expect(isBrowserRenderHostNegative('fail502.example.com', t0 + DEFAULT_BROWSER_RENDER_FAILURE_NEGATIVE_TTL_MS - 1)).toBe(true);
		expect(isBrowserRenderHostNegative('fail502.example.com', t0 + DEFAULT_BROWSER_RENDER_FAILURE_NEGATIVE_TTL_MS)).toBe(false);

		mode = '403';
		expect(await fetchBrowserRenderHead('https://fail403.example.com/', cfg, { now: () => t0, skipDnsCheck: true, onFailureLog: l => logs.push(l) })).toBeNull();
		expect(isBrowserRenderHostNegative('fail403.example.com', t0 + 1000)).toBe(true);

		mode = 'bad-final';
		expect(await fetchBrowserRenderHead('https://badfinal.example.com/', cfg, { now: () => t0, skipDnsCheck: true, onFailureLog: l => logs.push(l) })).toBeNull();
		expect(isBrowserRenderHostNegative('badfinal.example.com', t0 + 1000)).toBe(true);

		mode = '429';
		expect(await fetchBrowserRenderHead('https://rl429.example.com/', cfg, { now: () => t0, skipDnsCheck: true, onFailureLog: l => logs.push(l) })).toBeNull();
		expect(isBrowserRenderHostNegative('rl429.example.com', t0 + 1000)).toBe(false);

		expect(hits).toBe(4);
		expect(logs.some(l => l.status === 502 && l.error === 'browser_render_failed')).toBe(true);
		expect(logs.some(l => l.status === 403)).toBe(true);
		expect(logs.some(l => l.reason === 'final_url_rejected')).toBe(true);
		expect(JSON.stringify(logs)).not.toContain(SECRET);
	});

	test('summaly() 統合: enabled=false 無影響・薄口のみ発火・parseGeneral 経由サニタイズ・プラグイン除外・再薄口でネガティブキャッシュ', async () => {
		process.env.SUMMALY_ALLOW_PRIVATE_IP = 'true';

		let workerHits = 0;
		let workerHeadHtml = '<head><meta property="og:title" content="SPA Rendered Title"><meta property="og:description" content="Rendered desc"><meta property="og:image" content="javascript:alert(1)"></head>';
		const workerUrl = await listenHttp((req, res) => {
			workerHits++;
			void readRequestBody(req).then((rawBody) => {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({
					status: 200,
					final_url: readTargetUrlFromBody(rawBody),
					head_html: workerHeadHtml,
					browser_ms: 1000,
				}));
			});
		});

		const originUrl = await listenHttps((req, res) => {
			if (req.url === '/thin') {
				res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
				// isThinSummary は title === url.hostname を thin 判定する（テスト用ポート付き URL では host !== hostname）
				res.end('<html><head><title>127.0.0.1</title></head><body><div id="app"></div></body></html>');
				return;
			}
			if (req.url === '/rich') {
				res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
				res.end('<html><head><meta property="og:title" content="Static OG"><meta property="og:description" content="Static desc"></head></html>');
				return;
			}
			res.writeHead(404).end();
		});

		const cfg = makeConfig(workerUrl);

		// enabled = false は薄口でも Worker を呼ばない
		const disabledRes = await summaly(`${originUrl}/thin`, {
			followRedirects: false,
			browserRender: { ...cfg, enabled: false },
		});
		expect(workerHits).toBe(0);
		expect(disabledRes.description).toBeNull();

		// 非薄口ページでは Worker を呼ばない
		const richRes = await summaly(`${originUrl}/rich`, {
			followRedirects: false,
			browserRender: cfg,
		});
		expect(workerHits).toBe(0);
		expect(richRes.title).toBe('Static OG');

		// プラグイン一致時は薄口でも Worker を呼ばない
		const pluginRes = await summaly(`${originUrl}/thin`, {
			followRedirects: false,
			browserRender: cfg,
			plugins: [{
				name: 'dummy-thin',
				test: () => true,
				summarize: async () => ({
					title: null,
					icon: null,
					description: null,
					thumbnail: null,
					player: { url: null, width: null, height: null, allow: [] },
					sitename: null,
					activityPub: null,
					fediverseCreator: null,
				}),
			}],
		});
		expect(workerHits).toBe(0);
		expect(pluginRes.title).toBeNull();

		// 薄口ページは Worker で救済され、parseGeneral + sanitizeUrl を通る
		const rescued = await summaly(`${originUrl}/thin`, {
			followRedirects: false,
			browserRender: cfg,
		});
		expect(workerHits).toBe(1);
		expect(rescued.title).toBe('SPA Rendered Title');
		expect(rescued.description).toBe('Rendered desc');
		expect(rescued.thumbnail).toBeNull();

		// レンダリング後も薄口なら元結果維持 + host 単位ネガティブキャッシュ登録
		workerHeadHtml = '<head><title>127.0.0.1</title></head>';
		await summaly(`${originUrl}/thin`, {
			followRedirects: false,
			browserRender: cfg,
		});
		expect(workerHits).toBe(2);
		await summaly(`${originUrl}/thin`, {
			followRedirects: false,
			browserRender: cfg,
		});
		expect(workerHits).toBe(2);
	});

	test('予算の分離: 取得エラー側の上限で fetch_error のみ止まり thin は継続、0 で無効、UTC 日付切替で両方リセット', async () => {
		let hits = 0;
		const workerUrl = await listenHttp((_req, res) => {
			hits++;
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({
				status: 200,
				final_url: 'https://example.com/ok',
				head_html: '<head><title>OK</title></head>',
				browser_ms: 3000,
			}));
		});

		let fakeNow = Date.parse('2026-05-10T23:55:00Z');
		const cfg = makeConfig(workerUrl, { dailyBrowserSeconds: 9, fetchErrorDailyBrowserSeconds: 5 });

		// fetch_error が 3000ms x 2 = 6000ms >= 5000ms で止まる
		expect(await fetchBrowserRenderHead('https://example.com/e1', cfg, { now: () => fakeNow, skipDnsCheck: true, trigger: 'fetch_error' })).not.toBeNull();
		expect(await fetchBrowserRenderHead('https://example.com/e2', cfg, { now: () => fakeNow, skipDnsCheck: true, trigger: 'fetch_error' })).not.toBeNull();
		expect(await fetchBrowserRenderHead('https://example.com/e3', cfg, { now: () => fakeNow, skipDnsCheck: true, trigger: 'fetch_error' })).toBeNull();
		expect(hits).toBe(2);

		// thin は全体上限 (9000ms) までまだ使える
		expect(await fetchBrowserRenderHead('https://example.com/t1', cfg, { now: () => fakeNow, skipDnsCheck: true, trigger: 'thin' })).not.toBeNull();
		expect(hits).toBe(3);
		// 全体上限 9000ms に達したら thin も止まる
		expect(await fetchBrowserRenderHead('https://example.com/t2', cfg, { now: () => fakeNow, skipDnsCheck: true, trigger: 'thin' })).toBeNull();
		expect(hits).toBe(3);

		expect(getBrowserRenderDailyUsage(fakeNow).usedMs).toBe(9000);
		expect(getBrowserRenderDailyUsage(fakeNow).fetchErrorUsedMs).toBe(6000);

		// UTC 0 時を超えたら両方リセット
		fakeNow = Date.parse('2026-05-11T00:01:00Z');
		expect(getBrowserRenderDailyUsage(fakeNow).usedMs).toBe(0);
		expect(getBrowserRenderDailyUsage(fakeNow).fetchErrorUsedMs).toBe(0);
		expect(await fetchBrowserRenderHead('https://example.com/e4', cfg, { now: () => fakeNow, skipDnsCheck: true, trigger: 'fetch_error' })).not.toBeNull();
		expect(hits).toBe(4);

		// fetchErrorDailyBrowserSeconds = 0 なら fetch_error は無効、thin は動く
		resetBrowserRenderState();
		const zeroCfg = makeConfig(workerUrl, { dailyBrowserSeconds: 9, fetchErrorDailyBrowserSeconds: 0 });
		expect(await fetchBrowserRenderHead('https://example.com/e5', zeroCfg, { now: () => fakeNow, skipDnsCheck: true, trigger: 'fetch_error' })).toBeNull();
		expect(hits).toBe(4);
		expect(await fetchBrowserRenderHead('https://example.com/t3', zeroCfg, { now: () => fakeNow, skipDnsCheck: true, trigger: 'thin' })).not.toBeNull();
		expect(hits).toBe(5);
	});

	test('summaly() 統合: 取得エラー側の救済では元のホストに favicon の HEAD・oEmbed を送らず、thin では送る', async () => {
		process.env.SUMMALY_ALLOW_PRIVATE_IP = 'true';

		const workerUrl = await listenHttp((req, res) => {
			void readRequestBody(req).then((rawBody) => {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({
					status: 200,
					final_url: readTargetUrlFromBody(rawBody),
					head_html: '<head><meta property="og:title" content="Rendered"><meta property="og:description" content="Desc">'
						+ '<link rel="icon" href="/icon.png"><link rel="alternate" type="application/json+oembed" href="/oembed.json"></head>',
					browser_ms: 1000,
				}));
			});
		});
		const auxPaths: string[] = [];
		const originUrl = await listenHttps((req, res) => {
			if (req.url === '/icon.png' || req.url?.startsWith('/oembed')) {
				auxPaths.push(req.url);
				res.writeHead(404).end();
				return;
			}
			if (req.url === '/blocked') {
				res.writeHead(403, { 'content-type': 'text/html' }).end('forbidden');
				return;
			}
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
			res.end('<html><head><title>127.0.0.1</title></head><body></body></html>');
		});
		const cfg = makeConfig(workerUrl);

		recordBrowserRenderFetchError('127.0.0.1', Date.now() - BROWSER_RENDER_FETCH_ERROR_MIN_INTERVAL_MS - 1000);
		const rescued = await summaly(`${originUrl}/blocked`, { followRedirects: false, browserRender: cfg });
		expect(rescued.title).toBe('Rendered');
		// 宣言された favicon は検証せずに使う
		expect(rescued.icon).toBe(`${originUrl}/icon.png`);
		expect(auxPaths).toEqual([]);

		resetBrowserRenderState();
		await summaly(`${originUrl}/thin`, { followRedirects: false, browserRender: cfg });
		expect(auxPaths).toContain('/icon.png');
		expect(auxPaths.some(p => p.startsWith('/oembed'))).toBe(true);
	});

	test('summaly() 統合: 取得エラー側で救えなかったら、理由と head の手がかりを記録し、最初の見送りは 1 時間', async () => {
		process.env.SUMMALY_ALLOW_PRIVATE_IP = 'true';

		const workerUrl = await listenHttp((req, res) => {
			void readRequestBody(req).then((rawBody) => {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({
					status: 200,
					final_url: readTargetUrlFromBody(rawBody),
					head_html: '<head><title>  Just a\n moment...  </title><meta property="og:title" content="Challenge"></head>',
					browser_ms: 343,
				}));
			});
		});
		const originUrl = await listenHttps((_req, res) => {
			res.writeHead(403, { 'content-type': 'text/html' }).end('forbidden');
		});
		const cfg = makeConfig(workerUrl);

		const t0 = Date.now();
		recordBrowserRenderFetchError('127.0.0.1', t0 - BROWSER_RENDER_FETCH_ERROR_MIN_INTERVAL_MS - 1000);
		const rec: CacheRecordingState = {};
		await expect(summaly(`${originUrl}/blocked`, { followRedirects: false, browserRender: cfg, _cacheRecording: rec })).rejects.toThrow();
		expect(rec.browserRender).toMatchObject({
			trigger: 'fetch_error',
			outcome: 'unrescuable',
			reason: 'no_rich_content',
			browserMs: 343,
			head: { title: 'Just a moment...', og: ['title'] },
		});
		expect(rec.browserRender?.head?.bytes).toBeGreaterThan(0);

		expect(isBrowserRenderHostNegative('127.0.0.1', t0 + BROWSER_RENDER_FETCH_ERROR_FIRST_UNRESCUABLE_TTL_MS - 5_000)).toBe(true);
		expect(isBrowserRenderHostNegative('127.0.0.1', Date.now() + BROWSER_RENDER_FETCH_ERROR_FIRST_UNRESCUABLE_TTL_MS + 1)).toBe(false);
	});

	test('summaly() 統合: 取得エラーは 2 回目から描画・救済後は 1 回目から描画・確定エラーや title のみは非救援', async () => {
		process.env.SUMMALY_ALLOW_PRIVATE_IP = 'true';

		let workerHits = 0;
		let workerHeadHtml = '<head><meta property="og:title" content="Rendered Product"><meta property="og:description" content="Rendered desc"></head>';
		const workerUrl = await listenHttp((req, res) => {
			workerHits++;
			void readRequestBody(req).then((rawBody) => {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({
					status: 200,
					final_url: readTargetUrlFromBody(rawBody),
					head_html: workerHeadHtml,
					browser_ms: 1000,
				}));
			});
		});

		const originUrl = await listenHttps((req, res) => {
			if (req.url === '/blocked') {
				res.writeHead(403, { 'content-type': 'text/html' }).end('forbidden');
				return;
			}
			res.writeHead(404).end();
		});

		const cfg = makeConfig(workerUrl);

		// 1 回目の 403 では描画せず、firstErrorAt だけ記録する
		await expect(summaly(`${originUrl}/blocked`, {
			followRedirects: false,
			browserRender: cfg,
		})).rejects.toThrow();
		expect(workerHits).toBe(0);

		// 1 回目から 10 分以上経過した状態を用意して再失敗すると描画し直して救援する
		resetBrowserRenderState();
		recordBrowserRenderFetchError('127.0.0.1', Date.now() - BROWSER_RENDER_FETCH_ERROR_MIN_INTERVAL_MS - 1000);
		const rescued = await summaly(`${originUrl}/blocked`, {
			followRedirects: false,
			browserRender: cfg,
		});
		expect(workerHits).toBe(1);
		expect(rescued.title).toBe('Rendered Product');
		expect(rescued.description).toBe('Rendered desc');

		// 404 は確定的な失敗なので救済済みホストでも描画しない
		await expect(summaly(`${originUrl}/gone`, {
			followRedirects: false,
			browserRender: cfg,
		})).rejects.toThrow();
		expect(workerHits).toBe(1);

		// fetchErrorDailyBrowserSeconds = 0 なら取得エラーでは描画しない
		await expect(summaly(`${originUrl}/blocked`, {
			followRedirects: false,
			browserRender: { ...cfg, fetchErrorDailyBrowserSeconds: 0 },
		})).rejects.toThrow();
		expect(workerHits).toBe(1);

		// enabled = false なら取得エラーでも描画しない
		await expect(summaly(`${originUrl}/blocked`, {
			followRedirects: false,
			browserRender: { ...cfg, enabled: false },
		})).rejects.toThrow();
		expect(workerHits).toBe(1);

		// 救済済みホストは 1 回目から再描画し、title だけなら救援せずネガティブキャッシュに入れる
		workerHeadHtml = '<head><title>Access Denied</title></head>';
		await expect(summaly(`${originUrl}/blocked`, {
			followRedirects: false,
			browserRender: cfg,
		})).rejects.toThrow();
		expect(workerHits).toBe(2);
		await expect(summaly(`${originUrl}/blocked`, {
			followRedirects: false,
			browserRender: cfg,
		})).rejects.toThrow();
		expect(workerHits).toBe(2);
	});

	test('失敗した描画のブラウザ時間を加算し (429 / 503 quota_unavailable 除外)、取得エラー失敗は段階的 TTL を適用する', async () => {
		const DAY = 24 * 60 * 60 * 1000;
		let mode: '502-ms' | '502-text' | '429' | '503-quota' | 'timeout' = '502-ms';
		const workerUrl = await listenHttp((_req, res) => {
			if (mode === '502-ms') {
				res.writeHead(502, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ error: 'browser_render_failed', browser_ms: 4000 }));
				return;
			}
			if (mode === '502-text') {
				setTimeout(() => {
					res.writeHead(502, { 'content-type': 'text/plain' });
					res.end('bad gateway');
				}, 50);
				return;
			}
			if (mode === '429') {
				res.writeHead(429, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ error: 'rate_limited', retry_after_sec: 1 }));
				return;
			}
			if (mode === '503-quota') {
				res.writeHead(503, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ error: 'quota_unavailable' }));
				return;
			}
			setTimeout(() => {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ status: 200, head_html: '<head></head>', browser_ms: 1000 }));
			}, 150);
		});

		const t0 = Date.parse('2026-05-12T10:00:00Z');
		const cfg = makeConfig(workerUrl, { dailyBrowserSeconds: 20, fetchErrorDailyBrowserSeconds: 10, timeoutMs: 80 });

		// 1) 502 with browser_ms: 4000 が予算に加算され、fetch_error 起因なので段階的 TTL (1 日) になる
		expect(await fetchBrowserRenderHead('https://fail502a.example.com/', cfg, { now: () => t0, skipDnsCheck: true, trigger: 'fetch_error' })).toBeNull();
		expect(getBrowserRenderDailyUsage(t0).usedMs).toBe(4000);
		expect(getBrowserRenderDailyUsage(t0).fetchErrorUsedMs).toBe(4000);
		// 10 分後 (11 分経過) でも描画されない
		expect(isBrowserRenderHostNegative('fail502a.example.com', t0 + 11 * 60 * 1000)).toBe(true);
		expect(isBrowserRenderHostNegative('fail502a.example.com', t0 + DAY - 1)).toBe(true);
		expect(isBrowserRenderHostNegative('fail502a.example.com', t0 + DAY)).toBe(false);
		// 1 日後の再失敗で 4 日に伸びる (UTC 日付が t0 + DAY に切り替わる)
		expect(await fetchBrowserRenderHead('https://fail502a.example.com/', cfg, { now: () => t0 + DAY, skipDnsCheck: true, trigger: 'fetch_error' })).toBeNull();
		expect(isBrowserRenderHostNegative('fail502a.example.com', t0 + DAY + 3 * DAY)).toBe(true);
		expect(getBrowserRenderDailyUsage(t0 + DAY).fetchErrorUsedMs).toBe(4000);

		// 2) 503 quota_unavailable は加算せず、10 分のみで strikes を付けない
		mode = '503-quota';
		expect(await fetchBrowserRenderHead('https://quota.example.com/', cfg, { now: () => t0 + DAY, skipDnsCheck: true, trigger: 'fetch_error' })).toBeNull();
		expect(getBrowserRenderDailyUsage(t0 + DAY).fetchErrorUsedMs).toBe(4000);
		expect(isBrowserRenderHostNegative('quota.example.com', t0 + DAY + 1000)).toBe(true);
		expect(isBrowserRenderHostNegative('quota.example.com', t0 + DAY + DEFAULT_BROWSER_RENDER_FAILURE_NEGATIVE_TTL_MS)).toBe(false);

		// 3) 429 rate_limited も加算しない
		mode = '429';
		expect(await fetchBrowserRenderHead('https://rl.example.com/', cfg, { now: () => t0 + DAY, skipDnsCheck: true, trigger: 'fetch_error' })).toBeNull();
		expect(getBrowserRenderDailyUsage(t0 + DAY).fetchErrorUsedMs).toBe(4000);

		// 4) 非 JSON 502 は経過時間を加算する
		mode = '502-text';
		expect(await fetchBrowserRenderHead('https://plain502.example.com/', cfg, { now: () => t0 + DAY + 2000, skipDnsCheck: true, trigger: 'fetch_error' })).toBeNull();
		const afterPlain = getBrowserRenderDailyUsage(t0 + DAY + 2000).fetchErrorUsedMs;
		expect(afterPlain).toBeGreaterThan(4000);

		// 5) タイムアウト (request_error) も経過時間を加算する
		mode = 'timeout';
		expect(await fetchBrowserRenderHead('https://slow.example.com/', cfg, { now: () => t0 + DAY + 5000, skipDnsCheck: true, trigger: 'fetch_error' })).toBeNull();
		expect(getBrowserRenderDailyUsage(t0 + DAY + 5000).fetchErrorUsedMs).toBeGreaterThan(afterPlain);
	});

	test('tryBrowserRenderFallback: parseGeneral が例外を投げたときも段階的 TTL でネガティブキャッシュする', async () => {
		process.env.SUMMALY_ALLOW_PRIVATE_IP = 'true';

		let workerHits = 0;
		const workerUrl = await listenHttp((req, res) => {
			workerHits++;
			void readRequestBody(req).then((rawBody) => {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({
					status: 200,
					final_url: readTargetUrlFromBody(rawBody),
					head_html: '<head><meta property="og:title" content="Rendered"></head>',
					browser_ms: 1000,
				}));
			});
		});

		const originUrl = await listenHttps((_req, res) => {
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
			res.end('<html><head><title>127.0.0.1</title></head></html>');
		});

		const cfg = makeConfig(workerUrl);
		const actualGeneral = await vi.importActual<typeof import('@/general.js')>('@/general.js');
		// general() 内の呼び出しはモックを経由しないため、1 回目が tryBrowserRenderFallback の呼び出しになる
		vi.mocked(parseGeneral).mockRejectedValueOnce(new Error('parse boom'));

		try {
			await summaly(`${originUrl}/thin`, { followRedirects: false, browserRender: cfg });
			expect(workerHits).toBe(1);
			expect(isBrowserRenderHostNegative('127.0.0.1', Date.now() + 11 * 60 * 1000)).toBe(true);

			await summaly(`${originUrl}/thin`, { followRedirects: false, browserRender: cfg });
			expect(workerHits).toBe(1);
		} finally {
			vi.mocked(parseGeneral).mockImplementation(actualGeneral.parseGeneral);
		}
	});

	test('withBrowserRenderHostLock: 別ホストは並行・例外後に解放・タイムアウト時はスキップして後続を詰まらせない', async () => {
		// 1) 別ホストは互いに待たない
		let activeCount = 0;
		let maxActive = 0;
		let aFinished = false;
		let thirdStarted = false;
		let releaseA!: () => void;
		const aHold = new Promise<void>((r) => { releaseA = r; });
		let aEntered!: () => void;
		const aEnteredP = new Promise<void>((r) => { aEntered = r; });

		const pA = withBrowserRenderHostLock('host-a.example', 1000, async () => {
			activeCount++;
			maxActive = Math.max(maxActive, activeCount);
			try {
				aEntered();
				await aHold;
				aFinished = true;
				return 'a';
			} finally {
				activeCount--;
			}
		});
		await aEnteredP;
		const resB = await withBrowserRenderHostLock('host-b.example', 100, async () => 'b');
		expect(resB).toBe('b');

		// 2) 待機タイムアウトした呼び出しは fn を実行せず null を返し、先行完了後の 3 件目は正常実行される
		let timedOutCalled = false;
		let skippedFnCalled = false;
		const pTimeout = withBrowserRenderHostLock(
			'host-a.example',
			30,
			async () => {
				skippedFnCalled = true;
				return 'should-not-run';
			},
			() => {
				timedOutCalled = true;
			},
		);
		const pThird = withBrowserRenderHostLock('host-a.example', 1000, async () => {
			thirdStarted = true;
			activeCount++;
			maxActive = Math.max(maxActive, activeCount);
			try {
				expect(aFinished).toBe(true);
				return 'third';
			} finally {
				activeCount--;
			}
		});

		expect(await pTimeout).toBeNull();
		expect(timedOutCalled).toBe(true);
		expect(skippedFnCalled).toBe(false);
		expect(thirdStarted).toBe(false);

		releaseA();
		expect(await pA).toBe('a');
		expect(await pThird).toBe('third');
		expect(maxActive).toBe(1);

		// 3) 例外で終わっても排他は解放され、次の処理が実行できる
		await expect(withBrowserRenderHostLock('host-err.example', 1000, async () => {
			throw new Error('boom');
		})).rejects.toThrow('boom');
		expect(await withBrowserRenderHostLock('host-err.example', 100, async () => 'recovered')).toBe('recovered');
	});

	test('serialQueue: 待機中に日次予算を使い切ったら実行直前の再判定で見送り Worker を呼ばない', async () => {
		let hits = 0;
		const workerUrl = await listenHttp((req, res) => {
			hits++;
			void readRequestBody(req).then((rawBody) => {
				setTimeout(() => {
					res.writeHead(200, { 'content-type': 'application/json' });
					res.end(JSON.stringify({
						status: 200,
						final_url: readTargetUrlFromBody(rawBody),
						head_html: '<head><title>Budget</title></head>',
						browser_ms: 5000,
					}));
				}, 40);
			});
		});

		const logs: BrowserRenderFailureLog[] = [];
		const fakeNow = Date.parse('2026-05-10T10:00:00Z');
		const cfg = makeConfig(workerUrl, { dailyBrowserSeconds: 5 });

		const [r1, r2] = await Promise.all([
			fetchBrowserRenderHead('https://first.example.com/', cfg, { now: () => fakeNow, skipDnsCheck: true, onFailureLog: l => logs.push(l) }),
			fetchBrowserRenderHead('https://second.example.com/', cfg, { now: () => fakeNow, skipDnsCheck: true, onFailureLog: l => logs.push(l) }),
		]);
		expect(r1?.headHtml).toContain('Budget');
		expect(r2).toBeNull();
		expect(hits).toBe(1);
		expect(getBrowserRenderDailyUsage(fakeNow).usedMs).toBe(5000);
		expect(logs.some(l => l.reason === 'skipped_before_execute' && l.error === 'daily_budget')).toBe(true);
	});

	test('summaly() 統合: 同ホストの並行描画は前の判定完了を待ち、救えなかったら 2 件目は Worker を呼ばない（thin / fetch_error）', async () => {
		process.env.SUMMALY_ALLOW_PRIVATE_IP = 'true';

		let workerHits = 0;
		let workerMode: 'thin' | 'rich' = 'thin';
		let activeIconPath = '/slow-icon-thin.png';
		// 取得エラー側は favicon の HEAD を送らないので、Worker の応答を止めて判定を保留させる
		let gateWorker = false;
		const workerUrl = await listenHttp((req, res) => {
			workerHits++;
			const gate = gateWorker ? (iconRequested(), releaseIconP) : Promise.resolve();
			void Promise.all([readRequestBody(req), gate]).then(([rawBody]) => {
				const target = readTargetUrlFromBody(rawBody);
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({
					status: 200,
					final_url: target,
					head_html: workerMode === 'thin'
						? `<head><title>127.0.0.1</title><link rel="icon" href="${activeIconPath}"></head>`
						: `<head><meta property="og:title" content="Rescued"><meta property="og:description" content="Desc"><link rel="icon" href="${activeIconPath}"></head>`,
					browser_ms: 1000,
				}));
			});
		});

		let iconRequested!: () => void;
		let iconRequestedP = new Promise<void>((r) => { iconRequested = r; });
		let releaseIcon!: () => void;
		let releaseIconP = new Promise<void>((r) => { releaseIcon = r; });
		const originUrl = await listenHttps((req, res) => {
			if (req.url?.startsWith('/slow-icon-')) {
				iconRequested();
				void releaseIconP.then(() => res.writeHead(404).end());
				return;
			}
			if (req.url?.startsWith('/err')) {
				res.writeHead(403, { 'content-type': 'text/html' }).end('forbidden');
				return;
			}
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
			res.end('<html><head><title>127.0.0.1</title></head><body><div id="app"></div></body></html>');
		});

		const cfg = makeConfig(workerUrl, { timeoutMs: 2000 });
		const opts = { followRedirects: false, browserRender: cfg };

		// 1) thin 経路: 1 件目が救えなかったとき、2 件目は Worker を呼ばない
		const pThin1 = summaly(`${originUrl}/thin-a`, opts);
		await iconRequestedP;
		expect(workerHits).toBe(1);
		const pThin2 = summaly(`${originUrl}/thin-b`, opts);
		await new Promise(resolve => setTimeout(resolve, 30));
		expect(workerHits).toBe(1);
		releaseIcon();
		await Promise.all([pThin1, pThin2]);
		expect(workerHits).toBe(1);

		// 2) fetch_error 経路: 1 件目が救えなかったとき、2 件目は Worker を呼ばない
		resetBrowserRenderState();
		workerHits = 0;
		activeIconPath = '/slow-icon-err.png';
		iconRequestedP = new Promise<void>((r) => { iconRequested = r; });
		releaseIconP = new Promise<void>((r) => { releaseIcon = r; });
		recordBrowserRenderFetchError('127.0.0.1', Date.now() - BROWSER_RENDER_FETCH_ERROR_MIN_INTERVAL_MS - 1000);
		gateWorker = true;
		const pErr1 = summaly(`${originUrl}/err-a`, opts).catch(() => null);
		await iconRequestedP;
		expect(workerHits).toBe(1);
		const pErr2 = summaly(`${originUrl}/err-b`, opts).catch(() => null);
		await new Promise(resolve => setTimeout(resolve, 30));
		expect(workerHits).toBe(1);
		releaseIcon();
		await Promise.all([pErr1, pErr2]);
		expect(workerHits).toBe(1);
		gateWorker = false;

		// 3) 救えた場合: 2 件目も描画して救済される
		resetBrowserRenderState();
		workerHits = 0;
		workerMode = 'rich';
		activeIconPath = '/slow-icon-rich.png';
		let iconCount = 0;
		const firstIconDone = new Promise<void>((r) => {
			iconRequested = () => {
				iconCount++;
				if (iconCount === 1) r();
			};
		});
		releaseIconP = new Promise<void>((r) => { releaseIcon = r; });
		const pRich1 = summaly(`${originUrl}/rich-a`, opts);
		await firstIconDone;
		const pRich2 = summaly(`${originUrl}/rich-b`, opts);
		await new Promise(resolve => setTimeout(resolve, 30));
		expect(workerHits).toBe(1);
		releaseIcon();
		const [res1, res2] = await Promise.all([pRich1, pRich2]);
		expect(workerHits).toBe(2);
		expect(res1.title).toBe('Rescued');
		expect(res2.title).toBe('Rescued');

		// 4) 排他待ちタイムアウト: 1 件目の解析待ちが長い間に短い timeoutMs の 2 件目は描画せず元結果を返す
		resetBrowserRenderState();
		workerHits = 0;
		workerMode = 'thin';
		activeIconPath = '/slow-icon-timeout.png';
		iconRequestedP = new Promise<void>((r) => { iconRequested = r; });
		releaseIconP = new Promise<void>((r) => { releaseIcon = r; });
		const pSlow = summaly(`${originUrl}/slow-a`, opts);
		await iconRequestedP;
		const shortCfg = makeConfig(workerUrl, { timeoutMs: 50 });
		const timedOutRes = await summaly(`${originUrl}/slow-b`, { followRedirects: false, browserRender: shortCfg });
		expect(workerHits).toBe(1);
		expect(timedOutRes.description).toBeNull();
		releaseIcon();
		await pSlow;

		// 5) parseGeneral 例外でも排他が解放される
		resetBrowserRenderState();
		workerHits = 0;
		const actualGeneral = await vi.importActual<typeof import('@/general.js')>('@/general.js');
		vi.mocked(parseGeneral).mockRejectedValueOnce(new Error('parse boom'));
		try {
			await summaly(`${originUrl}/throw-a`, opts);
			expect(workerHits).toBe(1);
			expect(await withBrowserRenderHostLock('127.0.0.1', 100, async () => 'unlocked')).toBe('unlocked');
			expect(isBrowserRenderHostNegative('127.0.0.1')).toBe(true);
		} finally {
			vi.mocked(parseGeneral).mockImplementation(actualGeneral.parseGeneral);
		}
	});

	test('summaly(): 同一 URL の並行要求は進行中結果を共有し、Worker が速い場合・排他待ち上限を超える遅い場合の両方で 1 回だけ呼ぶ', async () => {
		process.env.SUMMALY_ALLOW_PRIVATE_IP = 'true';

		let workerHits = 0;
		let workerDelayMs = 20;

		const originUrl = await listenHttps((_req, res) => {
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
			res.end('<html><head><title>127.0.0.1</title></head></html>');
		});
		const workerUrl = await listenHttp((req, res) => {
			workerHits++;
			void readRequestBody(req).then((rawBody) => {
				const targetUrl = readTargetUrlFromBody(rawBody);
				setTimeout(() => {
					res.writeHead(200, { 'content-type': 'application/json' });
					res.end(JSON.stringify({
						status: 200,
						final_url: targetUrl,
						head_html: '<head><title>Rescued</title><meta property="og:description" content="Loaded by browser" /></head>',
						browser_ms: 50,
					}));
				}, workerDelayMs);
			});
		});

		const cfg = makeConfig(workerUrl, { timeoutMs: 6000 });
		const opts = { followRedirects: false, browserRender: cfg };

		// 1) 速い Worker: 1 回だけ呼ばれ、両方が救済結果を受け取り、変更が他方に波及しない
		workerHits = 0;
		workerDelayMs = 20;
		const [fast1, fast2] = await Promise.all([
			summaly(`${originUrl}/same-url-fast`, opts),
			summaly(`${originUrl}/same-url-fast`, opts),
		]);
		expect(workerHits).toBe(1);
		expect(fast1.title).toBe('Rescued');
		expect(fast1.description).toBe('Loaded by browser');
		expect(fast2.title).toBe('Rescued');
		expect(fast2.description).toBe('Loaded by browser');

		fast1.title = 'Mutated';
		fast1.player.allow.push('test-mutation-marker');
		expect(fast2.title).toBe('Rescued');
		expect(fast2.player.allow).not.toContain('test-mutation-marker');

		// 2) 遅い Worker (排他待ち上限 3 秒より長い): 2 件目もタイムアウトせず両方救済される
		resetBrowserRenderState();
		workerHits = 0;
		workerDelayMs = 3200;
		const [slow1, slow2] = await Promise.all([
			summaly(`${originUrl}/same-url-slow`, opts),
			summaly(`${originUrl}/same-url-slow`, opts),
		]);
		expect(workerHits).toBe(1);
		expect(slow1.title).toBe('Rescued');
		expect(slow1.description).toBe('Loaded by browser');
		expect(slow2.title).toBe('Rescued');
		expect(slow2.description).toBe('Loaded by browser');
	}, 15_000);

	test('fetchBrowserRenderHead: 事前見送り理由を onFailureLog で通知する', async () => {
		let mode: '429' | 'ok' = '429';
		const workerUrl = await listenHttp((req, res) => {
			void readRequestBody(req).then((rawBody) => {
				if (mode === '429') {
					res.writeHead(429, { 'content-type': 'application/json' });
					res.end(JSON.stringify({ error: 'rate_limited', retry_after_sec: 10 }));
					return;
				}
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({
					status: 200,
					final_url: readTargetUrlFromBody(rawBody),
					head_html: '<head><title>OK</title></head>',
					browser_ms: 5000,
				}));
			});
		});

		const logs: BrowserRenderFailureLog[] = [];
		const onFailureLog = (info: BrowserRenderFailureLog) => { logs.push(info); };
		const t0 = Date.parse('2026-05-10T10:00:00Z');
		const cfg = makeConfig(workerUrl, { dailyBrowserSeconds: 5, fetchErrorDailyBrowserSeconds: 0 });

		// invalid_target_url
		expect(await fetchBrowserRenderHead('http://insecure.example.com/', cfg, { now: () => t0, skipDnsCheck: true, onFailureLog })).toBeNull();
		expect(logs.at(-1)).toEqual({ reason: 'invalid_target_url' });

		// negative_host
		markBrowserRenderHostNegative('neg.example.com', t0);
		expect(await fetchBrowserRenderHead('https://neg.example.com/', cfg, { now: () => t0, skipDnsCheck: true, onFailureLog })).toBeNull();
		expect(logs.at(-1)).toEqual({ reason: 'negative_host' });

		// rate_limited (Worker 429 後にクールダウン判定)
		expect(await fetchBrowserRenderHead('https://rl.example.com/', cfg, { now: () => t0, skipDnsCheck: true, onFailureLog })).toBeNull();
		expect(logs.at(-1)?.reason).toBe('rate_limited');
		expect(await fetchBrowserRenderHead('https://rl2.example.com/', cfg, { now: () => t0 + 1000, skipDnsCheck: true, onFailureLog })).toBeNull();
		expect(logs.at(-1)).toEqual({ reason: 'rate_limited' });

		// fetch_error_budget (fetchErrorDailyBrowserSeconds = 0)
		expect(await fetchBrowserRenderHead('https://feb.example.com/', cfg, {
			now: () => t0 + 20_000,
			skipDnsCheck: true,
			trigger: 'fetch_error',
			onFailureLog,
		})).toBeNull();
		expect(logs.at(-1)).toEqual({ reason: 'fetch_error_budget' });

		// daily_budget
		mode = 'ok';
		expect(await fetchBrowserRenderHead('https://budget1.example.com/', cfg, {
			now: () => t0 + 20_000,
			skipDnsCheck: true,
			onFailureLog,
		})).not.toBeNull();
		expect(await fetchBrowserRenderHead('https://budget2.example.com/', cfg, {
			now: () => t0 + 20_000,
			skipDnsCheck: true,
			onFailureLog,
		})).toBeNull();
		expect(logs.at(-1)).toEqual({ reason: 'daily_budget' });
	});

	test('summaly() + _cacheRecording: 救済・救済不可・各見送り理由・共有フラグが記録される', async () => {
		process.env.SUMMALY_ALLOW_PRIVATE_IP = 'true';

		let originMode: 'thin' | 'error' = 'thin';
		let activeIconPath = '/outcome-icon-default.png';
		let iconRequested: (() => void) | null = null;
		let releaseIconP: Promise<void> | null = null;
		const originUrl = await listenHttps((req, res) => {
			if (req.url === activeIconPath) {
				iconRequested?.();
				const p = releaseIconP ?? Promise.resolve();
				void p.then(() => {
					res.writeHead(404);
					res.end();
				});
				return;
			}
			if (originMode === 'error') {
				res.writeHead(403, { 'content-type': 'text/html; charset=utf-8' });
				res.end('<html><head><title>Forbidden</title></head></html>');
				return;
			}
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
			res.end('<html><head><title>127.0.0.1</title></head></html>');
		});

		let workerMode: 'rich' | 'thin' | '502' | '429' | 'hold' = 'rich';
		let releaseHold!: () => void;
		let holdP = Promise.resolve();
		let workerHits = 0;
		const workerUrl = await listenHttp((req, res) => {
			workerHits++;
			void readRequestBody(req).then((rawBody) => {
				const respond = (): void => {
					if (workerMode === '502') {
						res.writeHead(502, { 'content-type': 'application/json' });
						res.end(JSON.stringify({ error: 'browser_render_failed', browser_ms: 120 }));
						return;
					}
					if (workerMode === '429') {
						res.writeHead(429, { 'content-type': 'application/json' });
						res.end(JSON.stringify({ error: 'rate_limited', retry_after_sec: 10 }));
						return;
					}
					const target = readTargetUrlFromBody(rawBody);
					const headHtml = workerMode === 'thin'
						? '<head><title>127.0.0.1</title></head>'
						: `<head><meta property="og:title" content="Rescued"><meta property="og:description" content="Loaded"><link rel="icon" href="${activeIconPath}"></head>`;
					res.writeHead(200, { 'content-type': 'application/json' });
					res.end(JSON.stringify({
						status: 200,
						final_url: target,
						head_html: headHtml,
						browser_ms: workerMode === 'rich' ? 321 : 111,
					}));
				};
				if (workerMode === 'hold') {
					void holdP.then(respond);
					return;
				}
				respond();
			});
		});

		const cfg = makeConfig(workerUrl, { dailyBrowserSeconds: 480 });

		// 1) rescued
		const recRescued: CacheRecordingState = {};
		await summaly(`${originUrl}/oc-rescued`, { followRedirects: false, browserRender: cfg, _cacheRecording: recRescued });
		expect(recRescued.browserRender).toEqual({
			trigger: 'thin',
			outcome: 'rescued',
			status: 200,
			browserMs: 321,
		});

		// 2) unrescuable
		resetBrowserRenderState();
		workerMode = 'thin';
		const recUnrescuable: CacheRecordingState = {};
		await summaly(`${originUrl}/oc-unrescuable`, { followRedirects: false, browserRender: cfg, _cacheRecording: recUnrescuable });
		expect(recUnrescuable.browserRender).toEqual({
			trigger: 'thin',
			outcome: 'unrescuable',
			reason: 'thin_result',
			status: 200,
			browserMs: 111,
			head: { bytes: 37, title: '127.0.0.1', og: [] },
		});

		// 3) negative_host (直前の unrescuable で外れている)
		const recNeg: CacheRecordingState = {};
		await summaly(`${originUrl}/oc-neg`, { followRedirects: false, browserRender: cfg, _cacheRecording: recNeg });
		expect(recNeg.browserRender).toEqual({
			trigger: 'thin',
			outcome: 'skipped',
			reason: 'negative_host',
		});

		// 4) daily_budget (先に予算を使い切る)
		resetBrowserRenderState();
		workerMode = 'rich';
		const tinyBudgetCfg = makeConfig(workerUrl, { dailyBrowserSeconds: 1 });
		await fetchBrowserRenderHead('https://burn-a.example.com/', tinyBudgetCfg, { skipDnsCheck: true });
		await fetchBrowserRenderHead('https://burn-b.example.com/', tinyBudgetCfg, { skipDnsCheck: true });
		await fetchBrowserRenderHead('https://burn-c.example.com/', tinyBudgetCfg, { skipDnsCheck: true });
		await fetchBrowserRenderHead('https://burn-d.example.com/', tinyBudgetCfg, { skipDnsCheck: true });
		const recBudget: CacheRecordingState = {};
		await summaly(`${originUrl}/oc-budget`, { followRedirects: false, browserRender: tinyBudgetCfg, _cacheRecording: recBudget });
		expect(recBudget.browserRender).toEqual({
			trigger: 'thin',
			outcome: 'skipped',
			reason: 'daily_budget',
		});

		// 5) fetch_error_first と fetch_error_interval
		resetBrowserRenderState();
		originMode = 'error';
		const recErrFirst: CacheRecordingState = {};
		await expect(summaly(`${originUrl}/oc-err-1`, { followRedirects: false, browserRender: cfg, _cacheRecording: recErrFirst })).rejects.toThrow();
		expect(recErrFirst.browserRender).toEqual({
			trigger: 'fetch_error',
			outcome: 'skipped',
			reason: 'fetch_error_first',
		});
		const recErrInterval: CacheRecordingState = {};
		await expect(summaly(`${originUrl}/oc-err-2`, { followRedirects: false, browserRender: cfg, _cacheRecording: recErrInterval })).rejects.toThrow();
		expect(recErrInterval.browserRender).toEqual({
			trigger: 'fetch_error',
			outcome: 'skipped',
			reason: 'fetch_error_interval',
		});

		// 6) Worker 失敗 (502 browser_render_failed) は outcome: 'failed'
		resetBrowserRenderState();
		originMode = 'thin';
		workerMode = '502';
		const rec502: CacheRecordingState = {};
		await summaly(`${originUrl}/oc-502`, { followRedirects: false, browserRender: cfg, _cacheRecording: rec502 });
		expect(rec502.browserRender).toEqual({
			trigger: 'thin',
			outcome: 'failed',
			reason: 'http_error',
			status: 502,
			error: 'browser_render_failed',
		});

		// 6b) Worker の 429 は failed、直後のクールダウン事前見送りは skipped で分かれる
		resetBrowserRenderState();
		workerMode = '429';
		const rec429Worker: CacheRecordingState = {};
		await summaly(`${originUrl}/oc-429-a`, { followRedirects: false, browserRender: cfg, _cacheRecording: rec429Worker });
		expect(rec429Worker.browserRender).toEqual({
			trigger: 'thin',
			outcome: 'failed',
			reason: 'rate_limited',
			status: 429,
			error: 'rate_limited',
		});
		const rec429Cooldown: CacheRecordingState = {};
		await summaly(`${originUrl}/oc-429-b`, { followRedirects: false, browserRender: cfg, _cacheRecording: rec429Cooldown });
		expect(rec429Cooldown.browserRender).toEqual({
			trigger: 'thin',
			outcome: 'skipped',
			reason: 'rate_limited',
		});

		// 7) host_lock_wait_timeout
		resetBrowserRenderState();
		workerMode = 'rich';
		activeIconPath = '/outcome-icon-lock-timeout.png';
		const iconWait = new Promise<void>((r) => { iconRequested = r; });
		releaseIconP = new Promise<void>((r) => {
			setTimeout(r, 120);
		});
		const recHolder: CacheRecordingState = {};
		const recLockTimeout: CacheRecordingState = {};
		const pHolder = summaly(`${originUrl}/oc-lock-a`, { followRedirects: false, browserRender: cfg, _cacheRecording: recHolder });
		await iconWait;
		await summaly(`${originUrl}/oc-lock-b`, {
			followRedirects: false,
			browserRender: makeConfig(workerUrl, { timeoutMs: 40 }),
			_cacheRecording: recLockTimeout,
		});
		await pHolder;
		expect(recLockTimeout.browserRender).toEqual({
			trigger: 'thin',
			outcome: 'skipped',
			reason: 'host_lock_wait_timeout',
		});
		iconRequested = null;
		releaseIconP = null;

		// 7b) ロック取得後の残り時間切れ (job_timeout)
		resetBrowserRenderState();
		const baseNow = Date.now();
		let releaseLock!: () => void;
		const lockHoldP = new Promise<void>((r) => { releaseLock = r; });
		let lockAcquired!: () => void;
		const lockAcquiredP = new Promise<void>((r) => { lockAcquired = r; });
		const pLockHolder = withBrowserRenderHostLock('127.0.0.1', 1000, async () => {
			lockAcquired();
			await lockHoldP;
		});
		await lockAcquiredP;
		const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow);
		const recJobTimeout: CacheRecordingState = {};
		try {
			const pWaiter = summaly(`${originUrl}/oc-job-timeout`, {
				followRedirects: false,
				browserRender: makeConfig(workerUrl, { timeoutMs: 200 }),
				_cacheRecording: recJobTimeout,
			});
			await new Promise(resolve => setTimeout(resolve, 30));
			nowSpy.mockReturnValue(baseNow + 500);
			releaseLock();
			await Promise.all([pLockHolder, pWaiter]);
		} finally {
			nowSpy.mockRestore();
		}
		expect(recJobTimeout.browserRender).toEqual({
			trigger: 'thin',
			outcome: 'skipped',
			reason: 'job_timeout',
		});

		// 8) queue_full (別ホストでキュー上限を埋めてから summaly() を呼ぶ)
		resetBrowserRenderState();
		workerMode = 'hold';
		holdP = new Promise<void>((r) => { releaseHold = r; });
		const fillers = Array.from({ length: MAX_BROWSER_RENDER_QUEUE_DEPTH }, (_, i) => (
			fetchBrowserRenderHead(`https://queue-fill-${i}.example.com/`, cfg, { skipDnsCheck: true, maxQueueWaitMs: 5000 })
		));
		const recQueueFull: CacheRecordingState = {};
		try {
			await summaly(`${originUrl}/oc-queue-full`, { followRedirects: false, browserRender: cfg, _cacheRecording: recQueueFull });
		} finally {
			releaseHold();
			await Promise.all(fillers);
		}
		expect(recQueueFull.browserRender).toEqual({
			trigger: 'thin',
			outcome: 'skipped',
			reason: 'queue_full',
		});

		// 9) 同一 URL 重複排除: 共有側のみ shared: true、Worker 呼び出しは 1 回
		resetBrowserRenderState();
		workerMode = 'rich';
		workerHits = 0;
		activeIconPath = '/outcome-icon-shared.png';
		const sharedIconWait = new Promise<void>((r) => { iconRequested = r; });
		let releaseSharedIcon!: () => void;
		releaseIconP = new Promise<void>((r) => { releaseSharedIcon = r; });
		const recLead: CacheRecordingState = {};
		const recFollow: CacheRecordingState = {};
		const pLead = summaly(`${originUrl}/oc-shared`, { followRedirects: false, browserRender: cfg, _cacheRecording: recLead });
		await sharedIconWait;
		const pFollow = summaly(`${originUrl}/oc-shared`, { followRedirects: false, browserRender: cfg, _cacheRecording: recFollow });
		// pFollow がオリジン取得を終えて tryBrowserRenderFallback の進行中共有へ入るまで待つ
		await new Promise(resolve => setTimeout(resolve, 30));
		releaseSharedIcon();
		await Promise.all([pLead, pFollow]);
		expect(workerHits).toBe(1);
		expect(recLead.browserRender).toEqual({
			trigger: 'thin',
			outcome: 'rescued',
			status: 200,
			browserMs: 321,
		});
		expect(recFollow.browserRender).toEqual({
			trigger: 'thin',
			outcome: 'rescued',
			status: 200,
			browserMs: 321,
			shared: true,
		});
	});

	test('Fastify モード: browser render info ログに結果・サニタイズ済み URL・shared が出力され秘密情報は出ない', async () => {
		process.env.SUMMALY_ALLOW_PRIVATE_IP = 'true';

		const logCalls: Array<{ level: string; data: Record<string, unknown>; msg?: string }> = [];
		const buildMockLogger = (): FastifyBaseLogger => {
			const recorder = (level: string) => (dataOrMsg: unknown, msg?: string) => {
				const data = typeof dataOrMsg === 'object' && dataOrMsg !== null
					? dataOrMsg as Record<string, unknown>
					: {};
				logCalls.push({ level, data, msg });
			};
			const inst = {
				level: 'info',
				fatal: recorder('fatal'),
				error: recorder('error'),
				warn: recorder('warn'),
				info: recorder('info'),
				debug: recorder('debug'),
				trace: recorder('trace'),
				silent: () => {},
				child: () => inst,
			};
			return inst as unknown as FastifyBaseLogger;
		};

		let originMode: 'thin' | 'rich' | 'error' = 'thin';
		const originUrl = await listenHttps((_req, res) => {
			if (originMode === 'error') {
				res.writeHead(403, { 'content-type': 'text/html; charset=utf-8' });
				res.end('<html><head><title>Forbidden</title></head></html>');
				return;
			}
			if (originMode === 'rich') {
				res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
				res.end('<html><head><meta property="og:title" content="Rich"><meta property="og:description" content="Already rich"></head></html>');
				return;
			}
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
			res.end('<html><head><title>127.0.0.1</title></head></html>');
		});

		const capturedSigs: string[] = [];
		let workerHits = 0;
		let workerDelayMs = 0;
		let workerMode: 'ok' | '502' | 'challenge' = 'ok';
		const headHtmlPayload = '<head><meta property="og:title" content="Fastify Rescued"><meta property="og:description" content="Desc"></head>';
		const challengeHeadHtml = '<head><title>127.0.0.1</title></head>';
		const workerUrl = await listenHttp((req, res) => {
			workerHits++;
			const sigHeader = req.headers['x-summaly-sig'];
			if (typeof sigHeader === 'string') capturedSigs.push(sigHeader);
			void readRequestBody(req).then((rawBody) => {
				const target = readTargetUrlFromBody(rawBody);
				setTimeout(() => {
					if (workerMode === '502') {
						res.writeHead(502, { 'content-type': 'application/json' });
						res.end(JSON.stringify({ error: 'browser_render_failed', browser_ms: 90 }));
						return;
					}
					res.writeHead(200, { 'content-type': 'application/json' });
					res.end(JSON.stringify({
						status: 200,
						final_url: target,
						head_html: workerMode === 'challenge' ? challengeHeadHtml : headHtmlPayload,
						browser_ms: 456,
					}));
				}, workerDelayMs);
			});
		});

		const cfg = makeConfig(workerUrl);
		const app = fastify({ loggerInstance: buildMockLogger() });
		await app.register(summalyPlugin, {
			inFlightDedup: false,
			inMemoryCache: false,
			browserRender: cfg,
		});
		const dedupApp = fastify({ loggerInstance: buildMockLogger() });
		await dedupApp.register(summalyPlugin, {
			inMemoryCache: false,
			browserRender: cfg,
		});
		const disabledApp = fastify({ loggerInstance: buildMockLogger() });
		await disabledApp.register(summalyPlugin, {
			inFlightDedup: false,
			inMemoryCache: false,
			browserRender: { ...cfg, enabled: false },
		});

		try {
			// 1) thin -> rescued: info ログ 1 行、クエリ・secret・署名・head_html を含まない
			const res1 = await app.inject({
				method: 'GET',
				url: '/',
				query: { url: `${originUrl}/fastify-thin?token=secret-query-value` },
			});
			expect(res1.statusCode).toBe(200);
			const brLogs1 = logCalls.filter(c => c.msg === 'browser render');
			expect(brLogs1).toHaveLength(1);
			expect(brLogs1[0].level).toBe('info');
			expect(brLogs1[0].data.browser_render).toEqual({
				trigger: 'thin',
				outcome: 'rescued',
				status: 200,
				browser_ms: 456,
			});
			expect(brLogs1[0].data.url).toBe(`${originUrl}/fastify-thin`);
			const serialized1 = JSON.stringify(brLogs1[0]);
			expect(serialized1).not.toContain('secret-query-value');
			expect(serialized1).not.toContain(SECRET);
			expect(serialized1).not.toContain('<meta');
			for (const sig of capturedSigs) {
				expect(serialized1).not.toContain(sig);
			}

			// 2) fetch_error catch 側でも info ログが 1 行出る
			resetBrowserRenderState();
			logCalls.length = 0;
			originMode = 'error';
			const resErr = await app.inject({
				method: 'GET',
				url: '/',
				query: { url: `${originUrl}/fastify-err?token=err-secret` },
			});
			expect(resErr.statusCode).toBe(500);
			const brLogsErr = logCalls.filter(c => c.msg === 'browser render');
			expect(brLogsErr).toHaveLength(1);
			expect(brLogsErr[0].level).toBe('info');
			expect(brLogsErr[0].data.browser_render).toEqual({
				trigger: 'fetch_error',
				outcome: 'skipped',
				reason: 'fetch_error_first',
			});
			expect(brLogsErr[0].data.url).toBe(`${originUrl}/fastify-err`);

			// 3) 判定に入らなかった要求 (通常リッチ HTML・browserRender 無効) では何も出ない
			resetBrowserRenderState();
			logCalls.length = 0;
			originMode = 'rich';
			const resRich = await app.inject({
				method: 'GET',
				url: '/',
				query: { url: `${originUrl}/fastify-rich` },
			});
			expect(resRich.statusCode).toBe(200);
			originMode = 'thin';
			const resDisabled = await disabledApp.inject({
				method: 'GET',
				url: '/',
				query: { url: `${originUrl}/fastify-disabled` },
			});
			expect(resDisabled.statusCode).toBe(200);
			expect(logCalls.filter(c => c.msg === 'browser render')).toHaveLength(0);

			// 4) 同一 URL 並行要求 (inFlightDedup: false) で 2 行出て片方に shared: true、Worker は 1 回
			resetBrowserRenderState();
			logCalls.length = 0;
			workerHits = 0;
			workerDelayMs = 40;
			const [p1, p2] = await Promise.all([
				app.inject({ method: 'GET', url: '/', query: { url: `${originUrl}/fastify-shared` } }),
				app.inject({ method: 'GET', url: '/', query: { url: `${originUrl}/fastify-shared` } }),
			]);
			expect(p1.statusCode).toBe(200);
			expect(p2.statusCode).toBe(200);
			expect(workerHits).toBe(1);
			const brLogsShared = logCalls.filter(c => c.msg === 'browser render');
			expect(brLogsShared).toHaveLength(2);
			expect(brLogsShared.filter(l => (l.data.browser_render as Record<string, unknown>).shared === true)).toHaveLength(1);
			expect(brLogsShared.filter(l => (l.data.browser_render as Record<string, unknown>).shared === undefined)).toHaveLength(1);

			// 5) Worker 失敗 (502) で outcome: 'failed' と error 欄が info ログに出力される
			resetBrowserRenderState();
			logCalls.length = 0;
			workerMode = '502';
			workerDelayMs = 0;
			const res502 = await app.inject({
				method: 'GET',
				url: '/',
				query: { url: `${originUrl}/fastify-502` },
			});
			expect(res502.statusCode).toBe(200);
			const brLogs502 = logCalls.filter(c => c.msg === 'browser render');
			expect(brLogs502).toHaveLength(1);
			expect(brLogs502[0].data.browser_render).toEqual({
				trigger: 'thin',
				outcome: 'failed',
				reason: 'http_error',
				status: 502,
				error: 'browser_render_failed',
			});

			// 5b) 救えなかったときは理由と head の手がかりを出す (head 本体は出さない)
			resetBrowserRenderState();
			logCalls.length = 0;
			workerMode = 'challenge';
			await app.inject({ method: 'GET', url: '/', query: { url: `${originUrl}/fastify-challenge` } });
			const brLogsChallenge = logCalls.filter(c => c.msg === 'browser render');
			expect(brLogsChallenge).toHaveLength(1);
			expect(brLogsChallenge[0].data.browser_render).toEqual({
				trigger: 'thin',
				outcome: 'unrescuable',
				reason: 'thin_result',
				status: 200,
				browser_ms: 456,
				head: { bytes: challengeHeadHtml.length, title: '127.0.0.1', og: [] },
			});
			expect(JSON.stringify(brLogsChallenge[0].data)).not.toContain('<head>');

			// 6) inFlightDedup: true (既定) では後続の同一 URL 要求はログを出さない (1 行だけ)
			resetBrowserRenderState();
			logCalls.length = 0;
			workerMode = 'ok';
			workerHits = 0;
			workerDelayMs = 40;
			const [d1, d2] = await Promise.all([
				dedupApp.inject({ method: 'GET', url: '/', query: { url: `${originUrl}/fastify-dedup` } }),
				dedupApp.inject({ method: 'GET', url: '/', query: { url: `${originUrl}/fastify-dedup` } }),
			]);
			expect(d1.statusCode).toBe(200);
			expect(d2.statusCode).toBe(200);
			expect(workerHits).toBe(1);
			const brLogsDedup = logCalls.filter(c => c.msg === 'browser render');
			expect(brLogsDedup).toHaveLength(1);
			expect(brLogsDedup[0].data.browser_render).toEqual({
				trigger: 'thin',
				outcome: 'rescued',
				status: 200,
				browser_ms: 456,
			});
		} finally {
			await app.close();
			await dedupApp.close();
			await disabledApp.close();
		}
	});

	test('summaly(): browserRenderOnFetchError を宣言したプラグインだけ、WAF 系の取得エラーで描画し plugin 名を記録する', async () => {
		process.env.SUMMALY_ALLOW_PRIVATE_IP = 'true';

		let workerHits = 0;
		let workerHeadHtml = '<head><meta property="og:title" content="Plugin Rescued"><meta property="og:description" content="Plugin desc"></head>';
		const workerUrl = await listenHttp((req, res) => {
			workerHits++;
			void readRequestBody(req).then((rawBody) => {
				setTimeout(() => {
					res.writeHead(200, { 'content-type': 'application/json' });
					res.end(JSON.stringify({
						status: 200,
						final_url: readTargetUrlFromBody(rawBody),
						head_html: workerHeadHtml,
						browser_ms: 700,
					}));
				}, 30);
			});
		});
		const cfg = makeConfig(workerUrl);

		let pluginError: () => Error = () => new StatusError('403 Forbidden', 403);
		let returnNull = false;
		const onPlugin = {
			name: 'waf-plugin',
			browserRenderOnFetchError: true,
			test: (u: URL) => u.pathname.startsWith('/on'),
			summarize: async () => {
				if (returnNull) return null;
				throw pluginError();
			},
		};
		const offPlugin = {
			name: 'plain-plugin',
			test: (u: URL) => u.pathname.startsWith('/off'),
			summarize: async () => {
				throw new StatusError('403 Forbidden', 403);
			},
		};
		const nonamePlugin = {
			browserRenderOnFetchError: true,
			test: (u: URL) => u.pathname.startsWith('/noname'),
			summarize: async () => {
				throw new StatusError('403 Forbidden', 403);
			},
		};
		const plugins = [onPlugin, offPlugin, nonamePlugin];
		const base = 'https://127.0.0.1:9';
		const run = (path: string, rec?: CacheRecordingState) => summaly(`${base}${path}`, {
			followRedirects: false,
			browserRender: cfg,
			plugins,
			...(rec !== undefined ? { _cacheRecording: rec } : {}),
		});

		// 宣言なしのプラグインは、ホストが救済済みでも描画しない
		clearBrowserRenderHostStrikes('127.0.0.1');
		recordBrowserRenderFetchError('127.0.0.1', Date.now() - BROWSER_RENDER_FETCH_ERROR_MIN_INTERVAL_MS - 1000);
		const offRec: CacheRecordingState = {};
		await expect(run('/off', offRec)).rejects.toThrow('403');
		expect(workerHits).toBe(0);
		expect(offRec.browserRender).toBeUndefined();

		// 宣言ありのプラグインは 1 回目では描画せず、2 回目 (10 分後) に描画して救う
		resetBrowserRenderState();
		const firstRec: CacheRecordingState = {};
		await expect(run('/on/1', firstRec)).rejects.toThrow('403');
		expect(workerHits).toBe(0);
		expect(firstRec.browserRender).toEqual({
			trigger: 'fetch_error',
			outcome: 'skipped',
			reason: 'fetch_error_first',
			plugin: 'waf-plugin',
		});

		resetBrowserRenderState();
		recordBrowserRenderFetchError('127.0.0.1', Date.now() - BROWSER_RENDER_FETCH_ERROR_MIN_INTERVAL_MS - 1000);
		const rescuedRec: CacheRecordingState = {};
		const rescued = await run('/on/2', rescuedRec);
		expect(workerHits).toBe(1);
		expect(rescued.title).toBe('Plugin Rescued');
		expect(rescued.description).toBe('Plugin desc');
		expect(rescued.url).toBe(`${base}/on/2`);
		expect(rescuedRec.browserRender).toEqual({
			trigger: 'fetch_error',
			outcome: 'rescued',
			status: 200,
			browserMs: 700,
			plugin: 'waf-plugin',
		});

		// 確定的な失敗 (404・410)・許可リスト外 (429)・null (failed summarize) では描画しない
		for (const make of [
			() => new StatusError('404 Not Found', 404),
			() => new StatusError('410 Gone', 410),
			() => new StatusError('429 Too Many Requests', 429),
		]) {
			pluginError = make;
			await expect(run('/on/final')).rejects.toThrow();
		}
		pluginError = () => new StatusError('403 Forbidden', 403);
		returnNull = true;
		await expect(run('/on/null')).rejects.toThrow('failed summarize');
		returnNull = false;
		expect(workerHits).toBe(1);

		// 名前のない外部プラグインは宣言どおり描画し、plugin 欄は付けない
		const nonameRec: CacheRecordingState = {};
		const nonameRescued = await run('/noname', nonameRec);
		expect(nonameRescued.title).toBe('Plugin Rescued');
		expect(workerHits).toBe(2);
		expect(nonameRec.browserRender).toEqual({
			trigger: 'fetch_error',
			outcome: 'rescued',
			status: 200,
			browserMs: 700,
		});

		// 同じ URL の重複排除で共有した側にも、自分が一致したプラグイン名を付ける
		const sharedUrl = `${base}/on/shared`;
		const otherPlugin = { ...onPlugin, name: 'other-plugin' };
		const recA: CacheRecordingState = {};
		const recB: CacheRecordingState = {};
		const [ra, rb] = await Promise.all([
			summaly(sharedUrl, { followRedirects: false, browserRender: cfg, plugins: [onPlugin], _cacheRecording: recA }),
			summaly(sharedUrl, { followRedirects: false, browserRender: cfg, plugins: [otherPlugin], _cacheRecording: recB }),
		]);
		expect(ra.title).toBe('Plugin Rescued');
		expect(rb.title).toBe('Plugin Rescued');
		expect(workerHits).toBe(3);
		const records = [recA.browserRender, recB.browserRender];
		expect(records.map(r => r?.plugin).sort()).toEqual(['other-plugin', 'waf-plugin']);
		expect(records.filter(r => r?.shared === true)).toHaveLength(1);
		expect(recA.browserRender?.plugin).toBe('waf-plugin');
		expect(recB.browserRender?.plugin).toBe('other-plugin');

		// 救えなかったらホストがネガティブキャッシュに入り、以後は Worker を呼ばない
		workerHeadHtml = '<head><title>Access Denied</title></head>';
		await expect(run('/on/denied')).rejects.toThrow('403');
		expect(workerHits).toBe(4);
		expect(isBrowserRenderHostNegative('127.0.0.1')).toBe(true);
		const negRec: CacheRecordingState = {};
		await expect(run('/on/after', negRec)).rejects.toThrow('403');
		expect(workerHits).toBe(4);
		expect(negRec.browserRender).toEqual({
			trigger: 'fetch_error',
			outcome: 'skipped',
			reason: 'negative_host',
			plugin: 'waf-plugin',
		});
	});

	test('Fastify モード: プラグインの取得エラーを救えたとき summaly error を出さず、browser render に plugin を出す', async () => {
		process.env.SUMMALY_ALLOW_PRIVATE_IP = 'true';
		const logCalls: Array<{ level: string; data: Record<string, unknown>; msg?: string }> = [];
		const recorder = (level: string) => (dataOrMsg: unknown, msg?: string) => {
			const data = typeof dataOrMsg === 'object' && dataOrMsg !== null ? dataOrMsg as Record<string, unknown> : {};
			logCalls.push({ level, data, msg });
		};
		const inst = {
			level: 'info',
			fatal: recorder('fatal'),
			error: recorder('error'),
			warn: recorder('warn'),
			info: recorder('info'),
			debug: recorder('debug'),
			trace: recorder('trace'),
			silent: () => {},
			child: () => inst,
		};

		const workerUrl = await listenHttp((req, res) => {
			void readRequestBody(req).then((rawBody) => {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({
					status: 200,
					final_url: readTargetUrlFromBody(rawBody),
					head_html: '<head><meta property="og:title" content="Logged"><meta property="og:description" content="Desc"></head>',
					browser_ms: 321,
				}));
			});
		});
		const app = fastify({ loggerInstance: inst as unknown as FastifyBaseLogger });
		await app.register(summalyPlugin, {
			inFlightDedup: false,
			inMemoryCache: false,
			browserRender: makeConfig(workerUrl),
			plugins: [{
				name: 'waf-plugin',
				browserRenderOnFetchError: true,
				test: (u: URL) => u.pathname.startsWith('/plugin-log'),
				summarize: async () => {
					throw new StatusError('403 Forbidden', 403);
				},
			}],
		});
		try {
			recordBrowserRenderFetchError('127.0.0.1', Date.now() - BROWSER_RENDER_FETCH_ERROR_MIN_INTERVAL_MS - 1000);
			const res = await app.inject({ method: 'GET', url: '/', query: { url: 'https://127.0.0.1:9/plugin-log?q=secret' } });
			expect(res.statusCode).toBe(200);
			expect(logCalls.filter(c => c.msg === 'summaly error')).toHaveLength(0);
			const brLogs = logCalls.filter(c => c.msg === 'browser render');
			expect(brLogs).toHaveLength(1);
			expect(brLogs[0].data).toEqual({
				browser_render: {
					trigger: 'fetch_error',
					outcome: 'rescued',
					status: 200,
					browser_ms: 321,
					plugin: 'waf-plugin',
				},
				url: 'https://127.0.0.1:9/plugin-log',
			});
		} finally {
			await app.close();
		}
	});

	describe('直行 (Part B)', () => {
		const HOST = '127.0.0.1';
		const BASE = 'https://127.0.0.1:9';

		async function setup() {
			process.env.SUMMALY_ALLOW_PRIVATE_IP = 'true';
			const state = {
				workerHits: 0,
				workerMode: 'rich' as 'rich' | 'title' | '429' | '502',
				pluginCalls: 0,
				pluginMode: 'error' as 'error' | 'ok',
			};
			const workerUrl = await listenHttp((req, res) => {
				state.workerHits++;
				void readRequestBody(req).then((rawBody) => {
					if (state.workerMode === '429') {
						res.writeHead(429, { 'content-type': 'application/json' });
						res.end(JSON.stringify({ error: 'rate_limited' }));
						return;
					}
					if (state.workerMode === '502') {
						res.writeHead(502, { 'content-type': 'application/json' });
						res.end(JSON.stringify({ error: 'browser_render_failed', browser_ms: 100 }));
						return;
					}
					res.writeHead(200, { 'content-type': 'application/json' });
					res.end(JSON.stringify({
						status: 200,
						final_url: readTargetUrlFromBody(rawBody),
						head_html: state.workerMode === 'rich'
							? '<head><meta property="og:title" content="Direct"><meta property="og:description" content="Direct desc"></head>'
							: '<head><title>Access Denied</title></head>',
						browser_ms: 500,
					}));
				});
			});
			const cfg = makeConfig(workerUrl);
			const wafPlugin = {
				name: 'waf-plugin',
				browserRenderOnFetchError: true,
				test: (u: URL) => u.pathname.startsWith('/on'),
				summarize: async () => {
					state.pluginCalls++;
					if (state.pluginMode === 'ok') {
						return {
							title: 'Normal',
							icon: null,
							description: 'Normal desc',
							thumbnail: null,
							player: { url: null, width: null, height: null, allow: [] },
							sitename: null,
							activityPub: null,
							fediverseCreator: null,
						};
					}
					throw new StatusError('403 Forbidden', 403);
				},
			};
			const plainPlugin = {
				name: 'plain-plugin',
				test: (u: URL) => u.pathname.startsWith('/off'),
				summarize: async () => {
					state.pluginCalls++;
					throw new StatusError('403 Forbidden', 403);
				},
			};
			const run = (path: string, rec?: CacheRecordingState, cfgOverride?: Partial<BrowserRenderConfig>) => summaly(`${BASE}${path}`, {
				followRedirects: false,
				browserRender: { ...cfg, ...cfgOverride },
				plugins: [wafPlugin, plainPlugin],
				...(rec !== undefined ? { _cacheRecording: rec } : {}),
			});
			return { state, run };
		}

		/** 取得エラーのあとの描画で 2 回続けて救えた状態にする */
		function enterDirect(nowMs = Date.now()): void {
			recordBrowserRenderRescue(HOST, 'fetch_error', nowMs);
			recordBrowserRenderRescue(HOST, 'fetch_error', nowMs);
		}

		test('取得エラーのあとの描画で 2 回続けて救えたら直行に入り、3 回目はプラグインを呼ばずに Worker だけ呼ぶ', async () => {
			const { state, run } = await setup();
			recordBrowserRenderFetchError(HOST, Date.now() - BROWSER_RENDER_FETCH_ERROR_MIN_INTERVAL_MS - 1000);

			expect((await run('/on/1')).title).toBe('Direct');
			expect(shouldRenderDirect(HOST)).toBe('none');
			expect((await run('/on/2')).title).toBe('Direct');
			expect(state.pluginCalls).toBe(2);
			expect(state.workerHits).toBe(2);

			const rec: CacheRecordingState = {};
			const direct = await run('/on/3', rec);
			expect(direct.title).toBe('Direct');
			expect(state.pluginCalls).toBe(2);
			expect(state.workerHits).toBe(3);
			expect(rec.browserRender).toEqual({
				trigger: 'direct',
				outcome: 'rescued',
				status: 200,
				browserMs: 500,
				plugin: 'waf-plugin',
			});
			// 経路学習キャッシュには記録しない
			expect(rec.strategy).toBeUndefined();
			// 直行も取得エラー側の予算から使う
			expect(getBrowserRenderDailyUsage().fetchErrorUsedMs).toBe(1500);
		});

		test('通常の経路が成功すると続けて救えた回数が 0 に戻り、thin と直行の描画では回数が増えない', () => {
			const t0 = Date.now();
			recordBrowserRenderRescue(HOST, 'fetch_error', t0);
			recordBrowserRenderNormalSuccess(HOST, t0 + 1);
			recordBrowserRenderRescue(HOST, 'fetch_error', t0 + 2);
			expect(shouldRenderDirect(HOST, t0 + 3)).toBe('none');
			recordBrowserRenderRescue(HOST, 'thin', t0 + 4);
			recordBrowserRenderRescue(HOST, 'thin', t0 + 5);
			expect(shouldRenderDirect(HOST, t0 + 6)).toBe('none');
			recordBrowserRenderRescue(HOST, 'fetch_error', t0 + 7);
			expect(shouldRenderDirect(HOST, t0 + 8)).toBe('direct');

			// 直行をやめた直後に、並行していた直行の描画が救えて返っても直行へ戻らない
			recordBrowserRenderNormalSuccess(HOST, t0 + 9);
			recordBrowserRenderRescue(HOST, 'direct', t0 + 10);
			recordBrowserRenderRescue(HOST, 'direct', t0 + 11);
			expect(shouldRenderDirect(HOST, t0 + 12)).toBe('none');
		});

		test('直行の描画が予算切れ・429・Worker の 5xx のときは通常の経路に戻り、同じ要求で 2 回目の描画をしない', async () => {
			const { state, run } = await setup();

			// 取得エラー側の予算切れ: Worker を呼ばずにプラグインへ戻り、プラグインの失敗でも描画しない
			enterDirect();
			// 直行の描画 1 回 (500 ms) で、取得エラー側の予算 400 ms を使い切る
			await run('/on/use-budget');
			expect(state.workerHits).toBe(1);
			const exhaustedRec: CacheRecordingState = {};
			await expect(run('/on/exhausted', exhaustedRec, { fetchErrorDailyBrowserSeconds: 0.4 })).rejects.toThrow('403');
			expect(state.workerHits).toBe(1);
			expect(state.pluginCalls).toBe(1);
			expect(exhaustedRec.browserRender).toEqual({
				trigger: 'direct',
				outcome: 'skipped',
				reason: 'fetch_error_budget',
				plugin: 'waf-plugin',
			});
			expect(shouldRenderDirect(HOST)).toBe('direct');

			// 429: Worker を 1 回だけ呼び、プラグインへ戻る。直行は続ける
			resetBrowserRenderState();
			enterDirect();
			state.workerHits = 0;
			state.pluginCalls = 0;
			state.workerMode = '429';
			const rlRec: CacheRecordingState = {};
			await expect(run('/on/429', rlRec)).rejects.toThrow('403');
			expect(state.workerHits).toBe(1);
			expect(state.pluginCalls).toBe(1);
			expect(rlRec.browserRender?.trigger).toBe('direct');
			expect(rlRec.browserRender?.reason).toBe('rate_limited');
			expect(shouldRenderDirect(HOST)).toBe('direct');

			// 5xx: Worker を 1 回だけ呼び、プラグインへ戻る。取得エラー側と同じく段階的 TTL で外し、直行をやめる
			resetBrowserRenderState();
			enterDirect();
			state.workerHits = 0;
			state.pluginCalls = 0;
			state.workerMode = '502';
			const failRec: CacheRecordingState = {};
			await expect(run('/on/502', failRec)).rejects.toThrow('403');
			expect(state.workerHits).toBe(1);
			expect(state.pluginCalls).toBe(1);
			expect(failRec.browserRender).toMatchObject({ trigger: 'direct', outcome: 'failed' });
			expect(isBrowserRenderHostNegative(HOST)).toBe(true);
			expect(shouldRenderDirect(HOST)).toBe('none');
		});

		test('直行の描画で救えなかったらネガティブキャッシュに入れて直行をやめ、その要求は通常の経路に戻る', async () => {
			const { state, run } = await setup();
			enterDirect();
			state.workerMode = 'title';
			const rec: CacheRecordingState = {};
			await expect(run('/on/denied', rec)).rejects.toThrow('403');
			expect(state.workerHits).toBe(1);
			expect(state.pluginCalls).toBe(1);
			expect(rec.browserRender).toMatchObject({ trigger: 'direct', outcome: 'unrescuable' });
			expect(isBrowserRenderHostNegative(HOST)).toBe(true);

			// ネガティブキャッシュが切れても直行には戻らない
			expect(shouldRenderDirect(HOST, Date.now() + 2 * 24 * 60 * 60 * 1000)).toBe('none');
		});

		test('24 時間たつと 1 件だけ通常の経路を先に試し、成功すれば直行をやめる', async () => {
			const { state, run } = await setup();
			enterDirect(Date.now() - BROWSER_RENDER_DIRECT_PROBE_INTERVAL_MS - 1000);
			state.pluginMode = 'ok';

			const recA: CacheRecordingState = {};
			const recB: CacheRecordingState = {};
			const [a, b] = await Promise.all([run('/on/probe-a', recA), run('/on/probe-b', recB)]);
			expect(a.title).toBe('Normal');
			expect(recA.browserRender).toEqual({
				trigger: 'direct',
				outcome: 'skipped',
				reason: 'normal_path_recovered',
				probe: true,
				plugin: 'waf-plugin',
			});
			// 並行する 2 件目は直行のまま
			expect(b.title).toBe('Direct');
			expect(recB.browserRender?.trigger).toBe('direct');
			expect(state.pluginCalls).toBe(1);
			expect(state.workerHits).toBe(1);

			expect(shouldRenderDirect(HOST)).toBe('none');
			await run('/on/after');
			expect(state.pluginCalls).toBe(2);
			expect(state.workerHits).toBe(1);
		});

		test('24 時間後の確認で通常の経路が取得エラーなら、取得エラーのあとの描画で救って直行を続ける', async () => {
			const { state, run } = await setup();
			enterDirect(Date.now() - BROWSER_RENDER_DIRECT_PROBE_INTERVAL_MS - 1000);

			const rec: CacheRecordingState = {};
			const rescued = await run('/on/probe-fail', rec);
			expect(rescued.title).toBe('Direct');
			expect(state.pluginCalls).toBe(1);
			expect(state.workerHits).toBe(1);
			expect(rec.browserRender).toEqual({
				trigger: 'fetch_error',
				outcome: 'rescued',
				status: 200,
				browserMs: 500,
				plugin: 'waf-plugin',
				probe: true,
			});
			expect(shouldRenderDirect(HOST)).toBe('direct');
		});

		test('無効時はストアを読み書きせず、有効時も記録のないホストの成功では 1 回しか読まない', async () => {
			const { state, run } = await setup();
			const dir = mkdtempSync(join(tmpdir(), 'summaly-br-direct-'));
			const store = await BrowserRenderNegativeStore.open(join(dir, 'cache.sqlite'));
			try {
				setBrowserRenderNegativeStore(store);
				enterDirect();
				const getSpy = vi.spyOn(store, 'lookup');
				const putSpy = vi.spyOn(store, 'put');
				state.pluginMode = 'ok';

				// 無効: 直行中のホストでも、成功・失敗とも読み書きしない
				resetBrowserRenderState();
				await run('/on/disabled-ok', undefined, { enabled: false });
				state.pluginMode = 'error';
				await expect(run('/on/disabled-err', undefined, { enabled: false })).rejects.toThrow('403');
				await expect(run('/off/disabled', undefined, { enabled: false })).rejects.toThrow('403');
				expect(getSpy).not.toHaveBeenCalled();
				expect(putSpy).not.toHaveBeenCalled();
				expect(state.workerHits).toBe(0);

				// 有効: 記録のないホストの成功を 3 回続けても、ストアを読むのは 1 回だけで書かない
				store.delete(HOST);
				resetBrowserRenderState();
				state.pluginMode = 'ok';
				for (let i = 0; i < 3; i++) await run(`/on/ok-${i}`);
				expect(getSpy).toHaveBeenCalledTimes(1);
				expect(putSpy).not.toHaveBeenCalled();
				expect(state.workerHits).toBe(0);
			} finally {
				clearBrowserRenderNegativeStore(store);
				store.close();
				rmSync(dir, { recursive: true, force: true });
			}
		});

		test('browserRenderOnFetchError を宣言していないプラグインの URL は、ホストが直行中でも直行しない', async () => {
			const { state, run } = await setup();
			enterDirect();
			await expect(run('/off/x')).rejects.toThrow('403');
			expect(state.pluginCalls).toBe(1);
			expect(state.workerHits).toBe(0);
			expect(shouldRenderDirect(HOST)).toBe('direct');
		});
	});
});
