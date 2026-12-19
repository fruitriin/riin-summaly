import http, { type Server } from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { execFileSync } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { summaly } from '@/index.js';
import { HedgeAbortedError, PREDECODED_UTF8, scpaping } from '@/utils/got.js';
import { StatusError } from '@/utils/status-error.js';
import {
	isAllowedHomeRelayUrl,
	viaHomeRelay,
	type HomeRelayConfig,
} from '@/utils/home-relay.js';
import {
	DomainStrategyCache,
	setActiveCache,
	type CacheRecordingState,
} from '@/utils/domain-strategy-cache.js';
import { getHedgeSuppressCache } from '@/utils/hedge-suppress.js';

function createLocalhostCert(): { key: Buffer; cert: string } {
	const dir = mkdtempSync(join(tmpdir(), 'hr-tls-'));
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

describe('isAllowedHomeRelayUrl', () => {
	test('https: と Tailscale http: (100.64.0.0/10 / *.ts.net) を許可する', () => {
		for (const ok of [
			'https://home-relay.example.com',
			'https://home-relay.example.com:8443',
			'http://100.64.0.1:8788',
			'http://100.127.255.254:8788',
			'http://home.tail1234.ts.net:8788',
		]) {
			expect(isAllowedHomeRelayUrl(ok).ok, ok).toBe(true);
		}
	});

	test('非 Tailscale http: / userinfo / 不正スキームを拒否する', () => {
		for (const bad of [
			'http://127.0.0.1:8788',
			'http://localhost:8788',
			'http://192.168.1.10:8788',
			'http://100.63.255.255:8788',
			'http://100.128.0.1:8788',
			'http://example.com:8788',
			'http://ts.net:8788',
			'http://evilts.net:8788',
			'ftp://home-relay.example.com',
			'https://user:pass@home-relay.example.com',
			'not-a-url',
		]) {
			expect(isAllowedHomeRelayUrl(bad).ok, bad).toBe(false);
		}
	});
});

describe('viaHomeRelay', () => {
	const servers: Server[] = [];
	const origCas = tls.getCACertificates('default');
	let tlsCreds: { key: Buffer; cert: string };
	let tmpDir: string;

	beforeAll(() => {
		tlsCreds = createLocalhostCert();
		tls.setDefaultCACertificates([...origCas, tlsCreds.cert]);
		tmpDir = mkdtempSync(join(tmpdir(), 'hr-cache-'));
	});

	afterAll(() => {
		tls.setDefaultCACertificates(origCas);
		rmSync(tmpDir, { recursive: true, force: true });
	});

	afterEach(async () => {
		setActiveCache(undefined);
		getHedgeSuppressCache().clear('127.0.0.1');
		for (const s of servers.splice(0)) {
			await new Promise<void>(resolve => s.close(() => resolve()));
		}
	});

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

	function listenTcp(handler: http.RequestListener): Promise<string> {
		const server = http.createServer(handler);
		servers.push(server);
		return new Promise((resolve) => {
			server.listen(0, '127.0.0.1', () => {
				const addr = server.address() as AddressInfo;
				resolve(`http://127.0.0.1:${addr.port}`);
			});
		});
	}

	function readBody(req: http.IncomingMessage): Promise<string> {
		return new Promise((resolve) => {
			const chunks: Buffer[] = [];
			req.on('data', (c: Buffer) => chunks.push(c));
			req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
		});
	}

	function makeConfig(url: string, overrides: Partial<HomeRelayConfig> = {}): HomeRelayConfig {
		return {
			enabled: true,
			url,
			secret: 'home-relay-secret',
			timeoutMs: 5000,
			impersonate: 'chrome',
			onlyOnFallback: true,
			...overrides,
		};
	}

	test('viaHomeRelay は直接呼び出し時にも平文インターネット URL / loopback http を拒否する', async () => {
		for (const bad of ['http://127.0.0.1:8788', 'http://192.168.1.1:8788', 'http://example.com:8788']) {
			await expect(viaHomeRelay(
				{ url: 'https://example.com/', method: 'GET', headers: {} },
				makeConfig(bad),
			)).rejects.toThrow(/home_relay invalid url/);
		}
	});

	test('v2 HMAC 署名・nonce・Content-Type を送信し、PREDECODED_UTF8 付き応答を返す', async () => {
		const secret = 'home-relay-secret';
		const prevCurlSecret = process.env.SUMMALY_CURL_CFFI_SECRET;
		process.env.SUMMALY_CURL_CFFI_SECRET = 'wrong-curl-cffi-secret';
		let seenTimeout = -1;
		let seenContentType = '';
		const seenNonces = new Set<string>();

		const url = await listenHttps(async (req, res) => {
			const raw = await readBody(req);
			seenContentType = String(req.headers['content-type'] ?? '');
			seenTimeout = (JSON.parse(raw) as { timeout: number }).timeout;
			const ts = String(req.headers['x-summaly-ts'] ?? '');
			const nonce = String(req.headers['x-summaly-nonce'] ?? '');
			const sig = String(req.headers['x-summaly-sig'] ?? '');
			const bodyHash = createHash('sha256').update(raw, 'utf8').digest('hex');
			const expected = createHmac('sha256', secret)
				.update(`POST\n/fetch\n${ts}\n${nonce}\n${bodyHash}`, 'utf8')
				.digest('hex');
			if (sig !== expected || seenNonces.has(nonce)) {
				res.writeHead(403, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ error: 'unauthorized', category: 'other' }));
				return;
			}
			seenNonces.add(nonce);
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({
				status: 200,
				final_url: 'https://www.nitori-net.jp/final',
				content_type: 'text/html; charset=utf-8',
				headers: { 'content-type': 'text/html; charset=utf-8' },
				body: '<html><title>Home OK</title></html>',
			}));
		});

		try {
			const res = await viaHomeRelay(
				{
					url: 'https://www.nitori-net.jp/start',
					method: 'GET',
					headers: { accept: 'text/html' },
					responseTimeout: 20000,
					operationTimeout: 3000,
				},
				makeConfig(url, { secret, timeoutMs: 8000 }),
			);
			expect(res.statusCode).toBe(200);
			expect(res.url).toBe('https://www.nitori-net.jp/final');
			expect(res.body).toContain('Home OK');
			expect((res as unknown as Record<symbol, unknown>)[PREDECODED_UTF8]).toBe(true);
			expect(seenContentType).toBe('application/json');
			expect(seenTimeout).toBe(3);
		} finally {
			if (prevCurlSecret === undefined) delete process.env.SUMMALY_CURL_CFFI_SECRET;
			else process.env.SUMMALY_CURL_CFFI_SECRET = prevCurlSecret;
		}
	});

	test('secret 未指定・AbortSignal・maxSize・ssrf_blocked・429・503 を適切に処理する', async () => {
		await expect(viaHomeRelay(
			{ url: 'https://example.com/', method: 'GET', headers: {} },
			makeConfig('https://home-relay.example.com', { secret: '' }),
		)).rejects.toThrow(/non-empty secret/);

		const abortUrl = await listenHttps((_req, res) => {
			setTimeout(() => {
				if (!res.writableEnded) res.writeHead(200).end('{}');
			}, 1000);
		});
		const ac = new AbortController();
		setTimeout(() => ac.abort(), 30);
		await expect(viaHomeRelay(
			{ url: 'https://example.com/', method: 'GET', headers: {} },
			makeConfig(abortUrl),
			ac.signal,
		)).rejects.toBeInstanceOf(HedgeAbortedError);

		const ssrfUrl = await listenHttps((_req, res) => {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ error: 'denied network rejected: 93.184.216.1', category: 'ssrf_blocked' }));
		});
		await expect(viaHomeRelay(
			{ url: 'https://example.com/', method: 'GET', headers: {} },
			makeConfig(ssrfUrl),
		)).rejects.toThrow(/Private IP rejected/);

		const bigUrl = await listenHttps((_req, res) => {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({
				status: 200,
				final_url: 'https://example.com/',
				content_type: 'text/html',
				headers: {},
				body: 'x'.repeat(2000),
			}));
		});
		await expect(viaHomeRelay(
			{ url: 'https://example.com/', method: 'GET', headers: {}, contentLengthLimit: 500 },
			makeConfig(bigUrl),
		)).rejects.toThrow(/maxSize exceeded/);

		const url429 = await listenHttps((_req, res) => {
			res.writeHead(429, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ error: 'rate limit exceeded', category: 'overloaded' }));
		});
		const err429 = await viaHomeRelay(
			{ url: 'https://example.com/', method: 'GET', headers: {} },
			makeConfig(url429),
		).catch((e: unknown) => e);
		expect(err429).toBeInstanceOf(StatusError);
		expect((err429 as StatusError).statusCode).toBe(429);

		const url503 = await listenHttps((_req, res) => {
			res.writeHead(503, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ error: 'too many concurrent requests', category: 'overloaded' }));
		});
		await expect(viaHomeRelay(
			{ url: 'https://example.com/', method: 'GET', headers: {} },
			makeConfig(url503),
		)).rejects.toThrow(/overloaded \(503\)/);
	});

	test('onlyOnFallback・確定エラー抑止・学習抑止・enabled = false の挙動', async () => {
		let relayHits = 0;
		const relayUrl = await listenHttps(async (req, res) => {
			await readBody(req);
			relayHits++;
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({
				status: 200,
				final_url: 'https://example.com/relay',
				content_type: 'text/html; charset=utf-8',
				headers: { 'content-type': 'text/html; charset=utf-8' },
				body: '<html><title>From Home</title></html>',
			}));
		});

		// enabled = false のときは outcomes にも出現せず一切呼ばれない
		const recDisabled: CacheRecordingState = {};
		await expect(scpaping('https://127.0.0.1:1/fail', {
			hedgedThresholdMs: 0,
			homeRelay: makeConfig(relayUrl, { enabled: false }),
			_cacheRecording: recDisabled,
			responseTimeout: 300,
			operationTimeout: 500,
		})).rejects.toThrow();
		expect(relayHits).toBe(0);
		expect(recDisabled.hedgeOutcomes?.home_relay).toBeUndefined();

		// Stage 1 が 404 / 410 で失敗した場合は Stage 2 (home_relay) を発火しない
		for (const code of [404, 410]) {
			getHedgeSuppressCache().clear('127.0.0.1');
			const finalProxyUrl = await listenTcp((_req, res) => {
				res.writeHead(code).end(`status ${code}`);
			});
			await expect(scpaping(`https://127.0.0.1:1/final-${code}`, {
				hedgedThresholdMs: 0,
				proxyFallback: { enabled: true, url: finalProxyUrl, secret: 'p', timeoutMs: 1000 },
				homeRelay: makeConfig(relayUrl, { onlyOnFallback: true }),
				responseTimeout: 300,
				operationTimeout: 1000,
			})).rejects.toThrow();
			expect(relayHits).toBe(0);
		}

		// onlyOnFallback = true で Stage 1 (proxy) が成功すれば home_relay は呼ばれない
		getHedgeSuppressCache().clear('127.0.0.1');
		let proxyHits = 0;
		const proxyUrl = await listenTcp((_req, res) => {
			proxyHits++;
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
			res.end('<html><title>From Proxy</title></html>');
		});
		const recStage1Win: CacheRecordingState = {};
		const resProxy = await scpaping('https://127.0.0.1:1/p', {
			hedgedThresholdMs: 0,
			proxyFallback: { enabled: true, url: proxyUrl, secret: 'p', timeoutMs: 2000 },
			homeRelay: makeConfig(relayUrl, { onlyOnFallback: true }),
			_cacheRecording: recStage1Win,
			responseTimeout: 500,
			operationTimeout: 1000,
		});
		expect(proxyHits).toBeGreaterThanOrEqual(1);
		expect(relayHits).toBe(0);
		expect(resProxy.body).toContain('From Proxy');
		expect(recStage1Win.strategy).toBe('proxy');
		expect(recStage1Win.hedgeOutcomes?.home_relay).toBeUndefined();

		// onlyOnFallback = true で Stage 1 全滅 (proxy 500) のとき Stage 2 で救援し、キャッシュには記録しない
		getHedgeSuppressCache().clear('127.0.0.1');
		const failingProxyUrl = await listenTcp((_req, res) => {
			res.writeHead(500).end('blocked');
		});
		const cache = new DomainStrategyCache();
		setActiveCache(cache);
		const recFallback: CacheRecordingState = {};
		const summalyRes = await summaly('https://127.0.0.1:1/only-home', {
			followRedirects: false,
			hedgedThresholdMs: 0,
			proxyFallback: { enabled: true, url: failingProxyUrl, secret: 'p', timeoutMs: 1000 },
			homeRelay: makeConfig(relayUrl, { onlyOnFallback: true }),
			_cacheRecording: recFallback,
			responseTimeout: 300,
			operationTimeout: 1500,
		});
		expect(relayHits).toBe(1);
		expect(summalyRes.title).toBe('From Home');
		expect(recFallback.strategy).toBe('home_relay');
		expect(recFallback.hedgeFired).toBe(true);
		expect(recFallback.skipRecordSuccess).toBe(true);
		expect(cache.lookup('https://127.0.0.1:1/only-home')).toBeUndefined();

		// onlyOnFallback = true のときは runtime JSONL に home_relay が残っていても Stage 1 champion にしない
		getHedgeSuppressCache().clear('127.0.0.1');
		const runtimePath = join(tmpDir, 'runtime.jsonl');
		const now = Date.now();
		writeFileSync(
			runtimePath,
			JSON.stringify({
				pathKey: '127.0.0.1/stale',
				strategy: 'home_relay',
				successCount: 3,
				consecutiveFailures: 0,
				lastSuccessAt: now,
				lastAttemptAt: now,
			}) + '\n',
			'utf8',
		);
		const staleCache = new DomainStrategyCache({ runtimePath });
		setActiveCache(staleCache);
		const resStaleFallback = await scpaping('https://127.0.0.1:1/stale', {
			hedgedThresholdMs: 0,
			proxyFallback: { enabled: true, url: proxyUrl, secret: 'p', timeoutMs: 2000 },
			homeRelay: makeConfig(relayUrl, { onlyOnFallback: true }),
			responseTimeout: 500,
			operationTimeout: 1000,
		});
		expect(resStaleFallback.body).toContain('From Proxy');
		expect(relayHits).toBe(1);

		// runtime JSONL に home_relay が残ったまま enabled = false でも他経路で取得できる
		getHedgeSuppressCache().clear('127.0.0.1');
		const resStaleDisabled = await scpaping('https://127.0.0.1:1/stale', {
			hedgedThresholdMs: 0,
			proxyFallback: { enabled: true, url: proxyUrl, secret: 'p', timeoutMs: 2000 },
			homeRelay: makeConfig(relayUrl, { enabled: false }),
			responseTimeout: 500,
			operationTimeout: 1000,
		});
		expect(resStaleDisabled.body).toContain('From Proxy');
		expect(relayHits).toBe(1);

		// onlyOnFallback = false のときは学習されて次回 Stage 1 で即発火する
		getHedgeSuppressCache().clear('127.0.0.1');
		const learnCache = new DomainStrategyCache();
		setActiveCache(learnCache);
		const recLearn: CacheRecordingState = {};
		const learnedRes = await summaly('https://127.0.0.1:1/learn-hr', {
			followRedirects: false,
			hedgedThresholdMs: 0,
			proxyFallback: { enabled: true, url: failingProxyUrl, secret: 'p', timeoutMs: 1000 },
			homeRelay: makeConfig(relayUrl, { onlyOnFallback: false }),
			_cacheRecording: recLearn,
			responseTimeout: 300,
			operationTimeout: 1500,
		});
		expect(learnedRes.title).toBe('From Home');
		expect(recLearn.skipRecordSuccess).toBeUndefined();
		expect(learnCache.lookup('https://127.0.0.1:1/learn-hr')?.entry.strategy).toBe('home_relay');

		const recChamp: CacheRecordingState = {};
		const resChamp = await scpaping('https://127.0.0.1:1/learn-hr', {
			hedgedThresholdMs: 5000,
			homeRelay: makeConfig(relayUrl, { onlyOnFallback: false }),
			_cacheRecording: recChamp,
			responseTimeout: 1000,
			operationTimeout: 2000,
		});
		expect(resChamp.body).toContain('From Home');
		expect(recChamp.strategy).toBe('home_relay');
		expect(recChamp.hedgeFired).toBe(false);
	});

	test('Stage 2 は operationTimeout の残時間しか待たない', async () => {
		const failingProxyUrl = await listenTcp((_req, res) => {
			setTimeout(() => {
				if (!res.writableEnded) res.writeHead(500).end('slow fail');
			}, 120);
		});
		let seenTimeoutSec = -1;
		const slowRelayUrl = await listenHttps(async (req, res) => {
			const raw = await readBody(req);
			seenTimeoutSec = (JSON.parse(raw) as { timeout: number }).timeout;
			setTimeout(() => {
				if (!res.writableEnded) {
					res.writeHead(200, { 'content-type': 'application/json' });
					res.end(JSON.stringify({ status: 200, final_url: '', content_type: 'text/html', headers: {}, body: 'late' }));
				}
			}, 1500);
		});

		const start = Date.now();
		await expect(scpaping('https://127.0.0.1:1/deadline', {
			hedgedThresholdMs: 0,
			proxyFallback: { enabled: true, url: failingProxyUrl, secret: 'p', timeoutMs: 2000 },
			homeRelay: makeConfig(slowRelayUrl, { onlyOnFallback: true, timeoutMs: 5000 }),
			responseTimeout: 5000,
			operationTimeout: 260,
		})).rejects.toThrow();
		const elapsed = Date.now() - start;
		expect(elapsed).toBeLessThan(1000);
		if (seenTimeoutSec >= 0) {
			expect(seenTimeoutSec).toBeLessThanOrEqual(0.3);
		}
	});
});
