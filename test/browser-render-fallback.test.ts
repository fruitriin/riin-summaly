import http, { type Server } from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { summaly } from '@/index.js';
import {
	DEFAULT_BROWSER_RENDER_FAILURE_NEGATIVE_TTL_MS,
	DEFAULT_BROWSER_RENDER_MAX_RESPONSE_BYTES,
	DEFAULT_BROWSER_RENDER_NEGATIVE_TTL_MS,
	fetchBrowserRenderHead,
	getBrowserRenderDailyUsage,
	isBrowserRenderHostNegative,
	isPublicIpAddress,
	markBrowserRenderHostNegative,
	resetBrowserRenderState,
	resolveBrowserRenderSecret,
	validateBrowserRenderTargetUrl,
	type BrowserRenderConfig,
	type BrowserRenderFailureLog,
} from '@/utils/browser-render-fallback.js';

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

function verifyHmacRequest(req: http.IncomingMessage, secret = SECRET): { ok: boolean; targetUrl: string | null } {
	const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
	const targetUrl = reqUrl.searchParams.get('url');
	const sig = req.headers['x-summaly-sig'];
	const ts = req.headers['x-summaly-ts'];
	if (targetUrl === null || typeof sig !== 'string' || typeof ts !== 'string') {
		return { ok: false, targetUrl };
	}
	const expected = createHmac('sha256', secret).update(`${targetUrl}\n${ts}`).digest('hex');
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

	test('host 単位ネガティブキャッシュが 24 時間後に失効する', () => {
		const t0 = Date.parse('2026-05-01T00:00:00Z');
		expect(isBrowserRenderHostNegative('spa.example.com', t0)).toBe(false);
		markBrowserRenderHostNegative('SPA.EXAMPLE.COM', t0);
		expect(isBrowserRenderHostNegative('spa.example.com', t0 + 1000)).toBe(true);
		expect(isBrowserRenderHostNegative('spa.example.com', t0 + DEFAULT_BROWSER_RENDER_NEGATIVE_TTL_MS - 1)).toBe(true);
		expect(isBrowserRenderHostNegative('spa.example.com', t0 + DEFAULT_BROWSER_RENDER_NEGATIVE_TTL_MS)).toBe(false);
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

	test('HMAC 署名が正しく送られ、非 https / userinfo / private IP は送信前にスキップする', async () => {
		let hits = 0;
		let hmacOk = false;
		const workerUrl = await listenHttp((req, res) => {
			hits++;
			hmacOk = verifyHmacRequest(req).ok;
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({
				status: 200,
				final_url: 'https://example.com/ok',
				head_html: '<head><title>OK</title></head>',
				browser_ms: 1200,
			}));
		});

		delete process.env.SUMMALY_ALLOW_PRIVATE_IP;
		const cfg = makeConfig(workerUrl);

		expect(await fetchBrowserRenderHead('http://example.com/', cfg, { skipDnsCheck: true })).toBeNull();
		expect(await fetchBrowserRenderHead('https://user:pw@example.com/', cfg, { skipDnsCheck: true })).toBeNull();
		expect(await fetchBrowserRenderHead('https://127.0.0.1/', cfg, { skipDnsCheck: true })).toBeNull();
		expect(await fetchBrowserRenderHead('https://localhost/', cfg, { skipDnsCheck: true })).toBeNull();
		expect(hits).toBe(0);

		const res = await fetchBrowserRenderHead('https://example.com/ok', cfg, { skipDnsCheck: true });
		expect(hits).toBe(1);
		expect(hmacOk).toBe(true);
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
			const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
			seenUrls.push(parsed.searchParams.get('url') ?? '');
			setTimeout(() => {
				active--;
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({
					status: 200,
					final_url: parsed.searchParams.get('url'),
					head_html: '<head><title>Serial</title></head>',
					browser_ms: 100,
				}));
			}, 40);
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
			const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
			setTimeout(() => {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({
					status: 200,
					final_url: parsed.searchParams.get('url'),
					head_html: '<head><title>Slow</title></head>',
					browser_ms: 100,
				}));
			}, 120);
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
			const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({
				status: 200,
				final_url: parsed.searchParams.get('url'),
				head_html: workerHeadHtml,
				browser_ms: 1000,
			}));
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

	test('summaly() 統合: 取得エラーでも確定的な失敗でなければ描画し直し、title だけの結果は救援にしない', async () => {
		process.env.SUMMALY_ALLOW_PRIVATE_IP = 'true';

		let workerHits = 0;
		let workerHeadHtml = '<head><meta property="og:title" content="Rendered Product"><meta property="og:description" content="Rendered desc"></head>';
		const workerUrl = await listenHttp((req, res) => {
			workerHits++;
			const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({
				status: 200,
				final_url: parsed.searchParams.get('url'),
				head_html: workerHeadHtml,
				browser_ms: 1000,
			}));
		});

		const originUrl = await listenHttps((req, res) => {
			if (req.url === '/blocked') {
				res.writeHead(403, { 'content-type': 'text/html' }).end('forbidden');
				return;
			}
			res.writeHead(404).end();
		});

		const cfg = makeConfig(workerUrl);

		// 403 (bot block) は描画し直して救援する
		const rescued = await summaly(`${originUrl}/blocked`, {
			followRedirects: false,
			browserRender: cfg,
		});
		expect(workerHits).toBe(1);
		expect(rescued.title).toBe('Rendered Product');
		expect(rescued.description).toBe('Rendered desc');

		// 404 は確定的な失敗なので描画しない
		await expect(summaly(`${originUrl}/gone`, {
			followRedirects: false,
			browserRender: cfg,
		})).rejects.toThrow();
		expect(workerHits).toBe(1);

		// enabled = false なら取得エラーでも描画しない
		await expect(summaly(`${originUrl}/blocked`, {
			followRedirects: false,
			browserRender: { ...cfg, enabled: false },
		})).rejects.toThrow();
		expect(workerHits).toBe(1);

		// 描画結果が title だけ (bot block のページなど) なら救援せず、元のエラーを返して host をネガティブキャッシュする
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
});
