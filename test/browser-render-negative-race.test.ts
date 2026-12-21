/**
 * Browser Run のネガティブキャッシュで「救えなかった」事象が捨てられる競合の再現。
 * モデルと反例は formal/browser-render-negative/ （TLC の反例: spec/traces/buggy.json）。
 *
 * オラクル O1: 救えなかった事象を記録したあと、そのホストは TTL(strikes)（1 日 → 4 日 → …）で外される。
 * Worker の一時的な失敗でついた 10 分の記録は、この判定に影響しない。
 */
import http, { type Server } from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { summaly } from '@/index.js';
import {
	BROWSER_RENDER_FETCH_ERROR_MIN_INTERVAL_MS,
	DEFAULT_BROWSER_RENDER_FAILURE_NEGATIVE_TTL_MS,
	DEFAULT_BROWSER_RENDER_NEGATIVE_TTL_MS,
	clearBrowserRenderHostStrikes,
	clearBrowserRenderNegativeStore,
	fetchBrowserRenderHead,
	isBrowserRenderHostNegative,
	markBrowserRenderHostNegative,
	markBrowserRenderHostUnrescuable,
	recordBrowserRenderFetchError,
	resetBrowserRenderState,
	setBrowserRenderNegativeStore,
	type BrowserRenderConfig,
} from '@/utils/browser-render-fallback.js';
import { BrowserRenderNegativeStore } from '@/utils/browser-render-negative-store.js';

const DAY = DEFAULT_BROWSER_RENDER_NEGATIVE_TTL_MS;
const HOST = '127.0.0.1';

afterEach(() => {
	resetBrowserRenderState();
});

describe('TLC の反例の再生（関数を直接呼ぶ）', () => {
	test('前回の期限が切れたあと、判定待ちの間に一時的な失敗が入っても、救えなかった事象で段階が進む', () => {
		const t0 = 1_000_000_000_000;
		// Init: 期限切れの記録（strikes = 1）
		markBrowserRenderHostUnrescuable(HOST, t0);
		const t1 = t0 + DAY + 1;
		expect(isBrowserRenderHostNegative(HOST, t1)).toBe(false);
		// Start(j1) → FinishOk(j1, thin) → Start(j2) → FinishFail(j2)
		markBrowserRenderHostNegative(HOST, t1 + 2, DEFAULT_BROWSER_RENDER_FAILURE_NEGATIVE_TTL_MS);
		// MarkUnrescuable(j1): strikes = 2 なので 4 日外されるはず
		const ttl = markBrowserRenderHostUnrescuable(HOST, t1 + 3);
		expect(ttl).toBe(4 * DAY);
		expect(isBrowserRenderHostNegative(HOST, t1 + 3 + DAY)).toBe(true);
	});
});

function createLocalhostCert(): { key: Buffer; cert: string } {
	const dir = mkdtempSync(join(tmpdir(), 'br-race-tls-'));
	const keyPath = join(dir, 'key.pem');
	const certPath = join(dir, 'cert.pem');
	try {
		execFileSync('openssl', [
			'req', '-x509', '-newkey', 'rsa:2048', '-keyout', keyPath, '-out', certPath,
			'-days', '1', '-nodes', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
		], { stdio: 'ignore' });
		return { key: readFileSync(keyPath), cert: readFileSync(certPath, 'utf8') };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

describe('TLC の反例の再生（summaly() 全体）', () => {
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
		if (origAllowPrivate === undefined) delete process.env.SUMMALY_ALLOW_PRIVATE_IP;
		else process.env.SUMMALY_ALLOW_PRIVATE_IP = origAllowPrivate;
		for (const s of servers.splice(0)) {
			await new Promise<void>(resolve => s.close(() => resolve()));
		}
	});

	function listen(server: Server, scheme: string): Promise<string> {
		servers.push(server);
		return new Promise((resolve) => {
			server.listen(0, HOST, () => {
				resolve(`${scheme}://${HOST}:${(server.address() as AddressInfo).port}`);
			});
		});
	}

	test('URL A の判定待ちの間に URL B の描画が Worker の失敗で終わっても、A の「救えなかった」で 4 日外される', async () => {
		process.env.SUMMALY_ALLOW_PRIVATE_IP = 'true';

		// Init: 前回救えなかった記録（strikes = 1）が期限切れで残っている
		markBrowserRenderHostUnrescuable(HOST, Date.now() - 2 * DAY);
		expect(isBrowserRenderHostNegative(HOST)).toBe(false);

		let workerHits = 0;
		const workerUrl = await listen(http.createServer((req, res) => {
			workerHits++;
			const chunks: Buffer[] = [];
			req.on('data', (chunk: Buffer) => chunks.push(chunk));
			req.on('end', () => {
				const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { url?: string };
				const target = parsed.url ?? '';
				if (target.endsWith('/b')) {
					// FinishFail(j2): Worker の一時的な失敗
					res.writeHead(500, { 'content-type': 'application/json' }).end('{"error":"render_failed"}');
					return;
				}
				// FinishOk(j1, thin): 描画しても title がホスト名だけ。icon は判定を待たせるための専用パス
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({
					status: 200,
					final_url: target,
					head_html: '<head><title>127.0.0.1</title><link rel="icon" href="/slow-icon-a.png"></head>',
					browser_ms: 1000,
				}));
			});
		}), 'http');

		let iconRequested!: () => void;
		const iconRequestedP = new Promise<void>((r) => { iconRequested = r; });
		let releaseIcon!: () => void;
		const releaseIconP = new Promise<void>((r) => { releaseIcon = r; });
		const originUrl = await listen(https.createServer({ key: tlsCreds.key, cert: tlsCreds.cert }, (req, res) => {
			if (req.url === '/a' || req.url === '/b') {
				res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
				res.end('<html><head><title>127.0.0.1</title></head><body><div id="app"></div></body></html>');
				return;
			}
			if (req.url === '/slow-icon-a.png') {
				iconRequested();
				void releaseIconP.then(() => res.writeHead(404).end());
				return;
			}
			res.writeHead(404).end();
		}), 'https');

		const cfg: BrowserRenderConfig = {
			enabled: true, url: workerUrl, secret: 'race-secret', timeoutMs: 5000, dailyBrowserSeconds: 480,
		};
		const opts = { followRedirects: false, browserRender: cfg };

		// j1: 描画は返り、parseGeneral の favicon 検証で判定待ちになる
		const p1 = summaly(`${originUrl}/a`, opts);
		await iconRequestedP;
		expect(workerHits).toBe(1);

		// j2: summaly() 同士はホスト単位排他で割り込まないが、下位の fetchBrowserRenderHead による
		// 一時的な 10 分失敗が parseGeneral 待ち中に起きても 4 日の段階的 TTL が失われないこと（多層防御）を検証する
		await fetchBrowserRenderHead(`${originUrl}/b`, cfg);
		expect(workerHits).toBe(2);

		// MarkUnrescuable(j1)
		releaseIcon();
		await p1;

		// オラクル O1: strikes = 2 → 4 日外される。11 分後（一時的な失敗の 10 分が切れたあと）も外れていてほしい
		expect(isBrowserRenderHostNegative(HOST, Date.now() + 11 * 60 * 1000)).toBe(true);
	});
});

describe('一時的な期限と段階的 TTL の分離（SQLite 永続化・fetch_error 経路）', () => {
	const tempDirs: string[] = [];
	const openStores: BrowserRenderNegativeStore[] = [];
	const servers: Server[] = [];

	async function openTempStore(): Promise<BrowserRenderNegativeStore> {
		const dir = mkdtempSync(join(tmpdir(), 'br-neg-separate-'));
		tempDirs.push(dir);
		const store = await BrowserRenderNegativeStore.open(join(dir, 'neg.sqlite'));
		openStores.push(store);
		setBrowserRenderNegativeStore(store);
		return store;
	}

	function listenHttp(handler: http.RequestListener): Promise<string> {
		const server = http.createServer(handler);
		servers.push(server);
		return new Promise((resolve) => {
			server.listen(0, HOST, () => {
				resolve(`http://${HOST}:${(server.address() as AddressInfo).port}`);
			});
		});
	}

	afterEach(async () => {
		for (const store of openStores.splice(0)) {
			clearBrowserRenderNegativeStore(store);
			store.close();
		}
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
		for (const server of servers.splice(0)) {
			await new Promise<void>(resolve => server.close(() => resolve()));
		}
	});

	test('fetch_error の 503 quota_unavailable は一時期限だけ付け、unrescuable の段階進行と firstErrorAt リセットを妨げない', async () => {
		const store = await openTempStore();
		const host = 'quota-race.example.com';
		const t0 = 1_000_000_000_000;

		const workerUrl = await listenHttp((_req, res) => {
			res.writeHead(503, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ error: 'quota_unavailable' }));
		});
		const cfg: BrowserRenderConfig = {
			enabled: true, url: workerUrl, secret: 'race-secret', timeoutMs: 5000, dailyBrowserSeconds: 480,
		};

		// 期限切れの strikes=1 を作り、firstErrorAt を記録しておく
		markBrowserRenderHostUnrescuable(host, t0);
		const t1 = t0 + DAY + 1;
		expect(recordBrowserRenderFetchError(host, t1)).toEqual({ allow: false, reason: 'fetch_error_first' });
		expect(store.get(host)?.firstErrorAt).toBe(t1);

		// quota_unavailable で 10 分の一時期限が付く（SQLite の expiresAt は増えない）
		const beforeExpiresAt = store.get(host)?.expiresAt;
		const res = await fetchBrowserRenderHead(`https://${host}/a`, cfg, {
			now: () => t1 + 1000,
			skipDnsCheck: true,
			trigger: 'fetch_error',
		});
		expect(res).toBeNull();
		expect(isBrowserRenderHostNegative(host, t1 + 1000 + DEFAULT_BROWSER_RENDER_FAILURE_NEGATIVE_TTL_MS - 1)).toBe(true);
		expect(store.get(host)?.expiresAt).toBe(beforeExpiresAt);

		// 後続の unrescuable が 10 分期限に隠されず strikes=2（4 日）へ進み、firstErrorAt も消える
		const ttl = markBrowserRenderHostUnrescuable(host, t1 + 2000);
		expect(ttl).toBe(4 * DAY);
		expect(store.get(host)?.strikes).toBe(2);
		expect(store.get(host)?.firstErrorAt).toBeNull();
		expect(store.get(host)?.expiresAt).toBe(t1 + 2000 + 4 * DAY);
	});

	test('fetch_error の通常 Worker 失敗は引き続き段階的 TTL（1 日 → 4 日）が適用される', async () => {
		const store = await openTempStore();
		const host = 'fetch-err-staged.example.com';
		const t0 = 1_000_000_000_000;

		const workerUrl = await listenHttp((_req, res) => {
			res.writeHead(502, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ error: 'browser_render_failed', browser_ms: 1000 }));
		});
		const cfg: BrowserRenderConfig = {
			enabled: true, url: workerUrl, secret: 'race-secret', timeoutMs: 5000, dailyBrowserSeconds: 480,
		};

		expect(await fetchBrowserRenderHead(`https://${host}/a`, cfg, {
			now: () => t0,
			skipDnsCheck: true,
			trigger: 'fetch_error',
		})).toBeNull();
		expect(store.get(host)?.strikes).toBe(1);
		expect(store.get(host)?.expiresAt).toBe(t0 + DAY);

		const t1 = t0 + DAY + 1;
		expect(await fetchBrowserRenderHead(`https://${host}/b`, cfg, {
			now: () => t1,
			skipDnsCheck: true,
			trigger: 'fetch_error',
		})).toBeNull();
		expect(store.get(host)?.strikes).toBe(2);
		expect(store.get(host)?.expiresAt).toBe(t1 + 4 * DAY);
	});

	test('clearBrowserRenderHostStrikes は 10 分の一時期限を SQLite に書かず、メモリ上のブロックと長い期限は維持する', async () => {
		const store = await openTempStore();
		const t0 = 1_000_000_000_000;

		// 一時期限だけのホスト: SQLite には expiresAt=0 で書かれ、メモリ上は 10 分間ネガティブ維持
		const tempHost = 'clear-temp-only.example.com';
		markBrowserRenderHostNegative(tempHost, t0, DEFAULT_BROWSER_RENDER_FAILURE_NEGATIVE_TTL_MS);
		clearBrowserRenderHostStrikes(tempHost, t0 + 1000);
		expect(store.get(tempHost)?.expiresAt).toBe(0);
		expect(store.get(tempHost)?.strikes).toBe(0);
		expect(store.get(tempHost)?.rescuedAt).toBe(t0 + 1000);
		expect(isBrowserRenderHostNegative(tempHost, t0 + DEFAULT_BROWSER_RENDER_FAILURE_NEGATIVE_TTL_MS - 1)).toBe(true);
		expect(isBrowserRenderHostNegative(tempHost, t0 + DEFAULT_BROWSER_RENDER_FAILURE_NEGATIVE_TTL_MS)).toBe(false);

		// 段階的 TTL が有効なホスト: SQLite にも長い expiresAt が残る
		const longHost = 'clear-long-ttl.example.com';
		markBrowserRenderHostUnrescuable(longHost, t0);
		clearBrowserRenderHostStrikes(longHost, t0 + 1000);
		expect(store.get(longHost)?.expiresAt).toBe(t0 + DAY);
		expect(store.get(longHost)?.strikes).toBe(0);
		expect(store.get(longHost)?.rescuedAt).toBe(t0 + 1000);
		expect(isBrowserRenderHostNegative(longHost, t0 + DAY - 1)).toBe(true);
	});

	test('recordBrowserRenderFetchError は 10 分の一時期限内は negative_host を返して firstErrorAt を記録・永続化しない', async () => {
		const store = await openTempStore();
		const host = 'fetch-err-temp-block.example.com';
		const t0 = 1_000_000_000_000;

		markBrowserRenderHostNegative(host, t0, DEFAULT_BROWSER_RENDER_FAILURE_NEGATIVE_TTL_MS);
		expect(recordBrowserRenderFetchError(host, t0 + 1000)).toEqual({ allow: false, reason: 'negative_host' });
		expect(store.get(host)).toBeNull();

		// 10 分経過後は通常どおり初回失敗として記録し、最小間隔後に許可される
		const tAfter = t0 + DEFAULT_BROWSER_RENDER_FAILURE_NEGATIVE_TTL_MS;
		expect(recordBrowserRenderFetchError(host, tAfter)).toEqual({ allow: false, reason: 'fetch_error_first' });
		expect(store.get(host)?.firstErrorAt).toBe(tAfter);
		expect(store.get(host)?.expiresAt).toBe(0);
		expect(recordBrowserRenderFetchError(host, tAfter + BROWSER_RENDER_FETCH_ERROR_MIN_INTERVAL_MS)).toEqual({ allow: true });
	});

	test('markBrowserRenderHostUnrescuable が段階的 TTL 有効中で早期 return しても firstErrorAt は null にクリアされる', async () => {
		const store = await openTempStore();
		const host = 'still-active-first-error.example.com';
		const t0 = 1_000_000_000_000;

		markBrowserRenderHostUnrescuable(host, t0);
		expect(store.get(host)?.strikes).toBe(1);

		// SQLite 上に firstErrorAt が残った状態を再現（他プロセス書き込みや旧データ想定）
		store.put(host, {
			expiresAt: t0 + DAY,
			strikes: 1,
			firstErrorAt: t0 + 1000,
			rescuedAt: null,
			rescueStreak: 0,
			directSince: null,
			normalProbeAt: null,
		}, t0 + 1000);
		resetBrowserRenderState();

		const remaining = markBrowserRenderHostUnrescuable(host, t0 + 2000);
		expect(remaining).toBe(DAY - 2000);
		expect(store.get(host)?.strikes).toBe(1);
		expect(store.get(host)?.firstErrorAt).toBeNull();
		expect(store.get(host)?.expiresAt).toBe(t0 + DAY);
	});
});
