import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, test } from 'vitest';
import { extractHeadMetadata } from '../src/extract-head.js';
import { BrowserQuotaStore } from '../src/quota-do.js';
import { validateTargetUrl } from '../src/url-guard.js';
import worker, { type BrowserQuickActionPayload, type Env } from '../src/index.js';

const SECRET = 'test-shared-secret';

function sign(targetUrl: string, ts: number, secret = SECRET): string {
	return createHmac('sha256', secret).update(`${targetUrl}\n${ts}`).digest('hex');
}

function createSqliteQuotaEnv(): {
	env: Env;
	store: BrowserQuotaStore;
	db: DatabaseSync;
	calls: BrowserQuickActionPayload[];
	setBrowserHandler: (fn: (payload: BrowserQuickActionPayload) => Promise<Response>) => void;
} {
	const db = new DatabaseSync(':memory:');
	const store = new BrowserQuotaStore({
		exec<T extends Record<string, string | number | ArrayBuffer | null>>(query: string, ...bindings: unknown[]) {
			const stmt = db.prepare(query);
			const params = bindings as Array<string | number | Uint8Array | null>;
			if (/^\s*SELECT/i.test(query)) {
				const rows = stmt.all(...params) as unknown as T[];
				return { toArray: () => rows };
			}
			stmt.run(...params);
			return { toArray: () => [] };
		},
	});

	const calls: BrowserQuickActionPayload[] = [];
	let handler: (payload: BrowserQuickActionPayload) => Promise<Response> = async () =>
		new Response('<!doctype html><html><head><title>Default</title></head></html>', {
			status: 200,
			headers: {
				'content-type': 'text/html; charset=utf-8',
				'x-browser-ms-used': '1500',
			},
		});

	const fakeQuotaStub = {
		async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
			const url = new URL(typeof input === 'string' ? input : input.toString());
			const body = JSON.parse(String(init?.body ?? '{}')) as { date?: string; limitMs?: number; addMs?: number };
			if (url.pathname === '/check') {
				return new Response(JSON.stringify(store.check(body.date ?? '', body.limitMs ?? 0)), {
					status: 200,
					headers: { 'content-type': 'application/json' },
				});
			}
			if (url.pathname === '/record') {
				return new Response(JSON.stringify(store.record(body.date ?? '', body.addMs ?? 0, body.limitMs ?? 0)), {
					status: 200,
					headers: { 'content-type': 'application/json' },
				});
			}
			return new Response('not found', { status: 404 });
		},
	};

	const env = {
		SHARED_SECRET: SECRET,
		TIMESTAMP_WINDOW_MS: '300000',
		DAILY_BROWSER_SECONDS: '480',
		MAX_HEAD_BYTES: '131072',
		BROWSER: {
			async quickAction(_action: 'content', payload: BrowserQuickActionPayload): Promise<Response> {
				calls.push(payload);
				return handler(payload);
			},
		},
		BROWSER_QUOTA: {
			idFromName: () => ({ toString: () => 'global' }),
			get: () => fakeQuotaStub,
		},
	} as unknown as Env;

	return {
		env,
		store,
		db,
		calls,
		setBrowserHandler: (fn) => {
			handler = fn;
		},
	};
}

describe('url-guard', () => {
	test('公開 https URL を許可し、非 https / userinfo / 非公開 IP / 内部ホストを拒否する', () => {
		expect(validateTargetUrl('https://example.com/path?a=1').ok).toBe(true);

		const rejected = [
			'not-a-url',
			'http://example.com/',
			'ftp://example.com/',
			'https://user:pass@example.com/',
			'https://user@example.com/',
			'https://localhost/',
			'https://sub.localhost/',
			'https://printer.local/',
			'https://api.internal/',
			'https://router.home.arpa/',
			'https://metadata.google.internal/',
			'https://127.0.0.1/',
			'https://10.0.0.1/',
			'https://172.16.0.1/',
			'https://192.168.1.1/',
			'https://100.64.0.1/',
			'https://169.254.169.254/',
			'https://0.0.0.0/',
			'https://[::1]/',
			'https://[fc00::1]/',
			'https://[fe80::1]/',
			'https://[::ffff:127.0.0.1]/',
			'https://[::ffff:192.168.1.10]/',
			'https://[64:ff9b::c0a8:101]/',
			'https://[64:ff9b:1::1]/',
			'https://[2001:db8::1]/',
		];
		for (const url of rejected) {
			expect(validateTargetUrl(url).ok, url).toBe(false);
		}
	});
});

describe('extractHeadMetadata', () => {
	test('巨大なインライン script/style の後ろにある og:title を抽出し、偽タグや不要 link/SVG title を除外する', () => {
		const bigScript = `<script>var x = "${'a'.repeat(200_000)}"; var fake = '<meta property="og:title" content="FAKE"></head>';</script>`;
		const bigStyle = `<style>/* ${'b'.repeat(50_000)} */</style>`;
		const html = [
			'<!DOCTYPE html><html><head>',
			'<!-- <meta property="og:title" content="COMMENTED"> -->',
			bigScript,
			bigStyle,
			'<link rel="stylesheet" href="/app.css">',
			'<link rel="preload" href="/bundle.js" as="script">',
			'<link rel="icon" href="/favicon.ico">',
			'<link rel="apple-touch-icon" href="/apple.png">',
			'<link rel="canonical" href="https://example.com/item/1">',
			'<link rel="alternate" type="application/json+oembed" href="https://example.com/oembed">',
			'<title>Real Title</title>',
			'<meta property="og:title" content="Real OG Title">',
			'<meta property="og:image" content="https://example.com/og.png">',
			'<script type="application/ld+json">{"@context":"https://schema.org","name":"Item"}</script>',
			'</head><body>',
			'<svg><title>SVG Title</title></svg>',
			'</body></html>',
		].join('\n');

		const out = extractHeadMetadata(html, 131_072);
		expect(out).toContain('<title>Real Title</title>');
		expect(out).toContain('<meta property="og:title" content="Real OG Title">');
		expect(out).toContain('<meta property="og:image" content="https://example.com/og.png">');
		expect(out).toContain('<link rel="icon" href="/favicon.ico">');
		expect(out).toContain('<link rel="apple-touch-icon" href="/apple.png">');
		expect(out).toContain('<link rel="canonical" href="https://example.com/item/1">');
		expect(out).toContain('application/json+oembed');
		expect(out).toContain('application/ld+json');
		expect(out).not.toContain('FAKE');
		expect(out).not.toContain('COMMENTED');
		expect(out).not.toContain('SVG Title');
		expect(out).not.toContain('rel="stylesheet"');
		expect(out).not.toContain('rel="preload"');
		expect(out).not.toContain('aaa');
	});

	test('抽出結果が maxBytes を超えないよう制限し、meta/title を JSON-LD より優先して保持する', () => {
		const jsonLd = `<script type="application/ld+json">{"data":"${'x'.repeat(2000)}"}</script>`;
		const html = `<html><head><title>Keep Me</title><meta property="og:title" content="Keep OG">${jsonLd}</head></html>`;
		const out = extractHeadMetadata(html, 256);
		expect(new TextEncoder().encode(out).byteLength).toBeLessThanOrEqual(256);
		expect(out).toContain('<title>Keep Me</title>');
		expect(out).toContain('<meta property="og:title" content="Keep OG">');
		expect(out).not.toContain('application/ld+json');
	});
});

describe('BrowserQuotaStore (node:sqlite)', () => {
	test('累積加算・上限超過・UTC 日付切替リセットと旧日付削除が動く', () => {
		const db = new DatabaseSync(':memory:');
		const store = new BrowserQuotaStore({
			exec<T extends Record<string, string | number | ArrayBuffer | null>>(query: string, ...bindings: unknown[]) {
				const stmt = db.prepare(query);
				const params = bindings as Array<string | number | Uint8Array | null>;
				if (/^\s*SELECT/i.test(query)) {
					return { toArray: () => stmt.all(...params) as unknown as T[] };
				}
				stmt.run(...params);
				return { toArray: () => [] };
			},
		});

		expect(store.check('2026-05-01', 5000)).toEqual({
			allowed: true,
			used_ms: 0,
			limit_ms: 5000,
			remaining_ms: 5000,
			utc_date: '2026-05-01',
		});

		expect(store.record('2026-05-01', 3000, 5000).exceeded).toBe(false);
		expect(store.check('2026-05-01', 5000).allowed).toBe(true);

		const second = store.record('2026-05-01', 2500, 5000);
		expect(second.used_ms).toBe(5500);
		expect(second.exceeded).toBe(true);
		expect(store.check('2026-05-01', 5000).allowed).toBe(false);

		// 日付切替でリセットされ、旧日付行が消える
		expect(store.check('2026-05-02', 5000).allowed).toBe(true);
		store.record('2026-05-02', 1000, 5000);
		const rows = db.prepare('SELECT utc_date, used_ms FROM daily_usage').all();
		expect(rows).toEqual([{ utc_date: '2026-05-02', used_ms: 1000 }]);
		db.close();
	});
});

describe('cf-browser-worker fetch handler', () => {
	test('GET /health は無認証で最小固定応答を返す', async () => {
		const { env, db } = createSqliteQuotaEnv();
		const res = await worker.fetch(new Request('https://worker.example/health'), env);
		expect(res.status).toBe(200);
		expect(res.headers.get('cache-control')).toBe('no-store');
		expect(await res.json()).toEqual({ ok: true, service: 'summaly-browser' });
		db.close();
	});

	test('認証・メソッド・URL ガード違反はすべて 403', async () => {
		const { env, db, calls } = createSqliteQuotaEnv();
		const target = 'https://example.com/';
		const ts = Date.now();
		const sig = sign(target, ts);

		// POST
		expect((await worker.fetch(new Request('https://worker.example/render', { method: 'POST' }), env)).status).toBe(403);
		// 署名不一致
		expect((await worker.fetch(
			new Request(`https://worker.example/render?url=${encodeURIComponent(target)}`, {
				headers: { 'x-summaly-sig': 'bad', 'x-summaly-ts': String(ts) },
			}),
			env,
		)).status).toBe(403);
		// 時刻窓超過
		const oldTs = ts - 400_000;
		expect((await worker.fetch(
			new Request(`https://worker.example/render?url=${encodeURIComponent(target)}`, {
				headers: { 'x-summaly-sig': sign(target, oldTs), 'x-summaly-ts': String(oldTs) },
			}),
			env,
		)).status).toBe(403);
		// 非 https
		const httpTarget = 'http://example.com/';
		expect((await worker.fetch(
			new Request(`https://worker.example/render?url=${encodeURIComponent(httpTarget)}`, {
				headers: { 'x-summaly-sig': sign(httpTarget, ts), 'x-summaly-ts': String(ts) },
			}),
			env,
		)).status).toBe(403);
		// userinfo
		const userTarget = 'https://u:p@example.com/';
		expect((await worker.fetch(
			new Request(`https://worker.example/render?url=${encodeURIComponent(userTarget)}`, {
				headers: { 'x-summaly-sig': sign(userTarget, ts), 'x-summaly-ts': String(ts) },
			}),
			env,
		)).status).toBe(403);
		// private IP
		const privTarget = 'https://192.168.1.10/';
		expect((await worker.fetch(
			new Request(`https://worker.example/render?url=${encodeURIComponent(privTarget)}`, {
				headers: { 'x-summaly-sig': sign(privTarget, ts), 'x-summaly-ts': String(ts) },
			}),
			env,
		)).status).toBe(403);
		// 正常 URL でも sig を確認
		const okRes = await worker.fetch(
			new Request(`https://worker.example/render?url=${encodeURIComponent(target)}`, {
				headers: { 'x-summaly-sig': sig, 'x-summaly-ts': String(ts) },
			}),
			env,
		);
		expect(okRes.status).toBe(200);
		expect(calls).toHaveLength(1);
		db.close();
	});

	test('quickAction に waitForSelector を渡さず domcontentloaded を指定し、抽出結果と browser_ms を返す', async () => {
		const { env, db, calls, setBrowserHandler } = createSqliteQuotaEnv();
		setBrowserHandler(async () => new Response(JSON.stringify({
			success: true,
			result: '<html><head><title>SPA</title><meta property="og:title" content="Rendered"></head></html>',
			meta: { finalUrl: 'https://example.com/final' },
		}), {
			status: 200,
			headers: {
				'content-type': 'application/json',
				'x-browser-ms-used': '2345',
			},
		}));

		const target = 'https://example.com/page';
		const ts = Date.now();
		const res = await worker.fetch(
			new Request(`https://worker.example/render?url=${encodeURIComponent(target)}`, {
				headers: { 'x-summaly-sig': sign(target, ts), 'x-summaly-ts': String(ts) },
			}),
			env,
		);
		expect(res.status).toBe(200);
		expect(calls).toHaveLength(1);
		expect(calls[0]).toEqual({
			url: 'https://example.com/page',
			rejectResourceTypes: ['image', 'font', 'media'],
			gotoOptions: { waitUntil: 'domcontentloaded' },
		});
		expect('waitForSelector' in (calls[0] as unknown as Record<string, unknown>)).toBe(false);

		const body = await res.json() as { status: number; final_url: string; head_html: string; browser_ms: number };
		expect(body.status).toBe(200);
		expect(body.final_url).toBe('https://example.com/final');
		expect(body.browser_ms).toBe(2345);
		expect(body.head_html).toContain('<meta property="og:title" content="Rendered">');
		db.close();
	});

	test('日次上限超過時は quickAction を呼ばずに 429 daily_limit_exceeded を返す', async () => {
		const { env, db, calls, store } = createSqliteQuotaEnv();
		const today = new Date().toISOString().slice(0, 10);
		store.record(today, 480_000, 480_000);

		const target = 'https://example.com/over';
		const ts = Date.now();
		const res = await worker.fetch(
			new Request(`https://worker.example/render?url=${encodeURIComponent(target)}`, {
				headers: { 'x-summaly-sig': sign(target, ts), 'x-summaly-ts': String(ts) },
			}),
			env,
		);
		expect(res.status).toBe(429);
		expect(calls).toHaveLength(0);
		const body = await res.json() as { error: string };
		expect(body.error).toBe('daily_limit_exceeded');
		db.close();
	});

	test('上流 quickAction の 429 は rate_limited と daily_limit_exceeded に区別する', async () => {
		const { env, db, setBrowserHandler } = createSqliteQuotaEnv();
		const target = 'https://example.com/rl';
		const ts = Date.now();

		setBrowserHandler(async () => new Response('Rate limit exceeded: 1 per 10 seconds', {
			status: 429,
			headers: { 'retry-after': '12' },
		}));
		const rateRes = await worker.fetch(
			new Request(`https://worker.example/render?url=${encodeURIComponent(target)}`, {
				headers: { 'x-summaly-sig': sign(target, ts), 'x-summaly-ts': String(ts) },
			}),
			env,
		);
		expect(rateRes.status).toBe(429);
		expect(await rateRes.json()).toEqual({ error: 'rate_limited', retry_after_sec: 12 });

		setBrowserHandler(async () => new Response('Daily browser time allowance exceeded', {
			status: 429,
		}));
		const dailyRes = await worker.fetch(
			new Request(`https://worker.example/render?url=${encodeURIComponent(target)}`, {
				headers: { 'x-summaly-sig': sign(target, ts), 'x-summaly-ts': String(ts) },
			}),
			env,
		);
		expect(dailyRes.status).toBe(429);
		const dailyBody = await dailyRes.json() as { error: string };
		expect(dailyBody.error).toBe('daily_limit_exceeded');
		db.close();
	});
});
