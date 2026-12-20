import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, test } from 'vitest';
import { extractHeadMetadata } from '../src/extract-head.js';
import { BrowserQuotaStore } from '../src/quota-do.js';
import { validateTargetUrl } from '../src/url-guard.js';
import worker, { type BrowserQuickActionPayload, type Env } from '../src/index.js';

const SECRET = 'test-shared-secret';

function sign(rawBody: string, ts: number, secret = SECRET): string {
	return createHmac('sha256', secret).update(`${ts}\n${rawBody}`).digest('hex');
}

function makeRenderRequest(
	rawBody: string,
	ts: number,
	overrides?: {
		url?: string;
		method?: string;
		headers?: Record<string, string | undefined>;
		sig?: string;
	},
): Request {
	const url = overrides?.url ?? 'https://worker.example/render';
	const method = overrides?.method ?? 'POST';
	const headers = new Headers({
		'content-type': 'application/json',
		'content-length': String(Buffer.byteLength(rawBody, 'utf8')),
		'x-summaly-sig': overrides?.sig ?? sign(rawBody, ts),
		'x-summaly-ts': String(ts),
	});
	if (overrides?.headers) {
		for (const [key, value] of Object.entries(overrides.headers)) {
			if (value === undefined) headers.delete(key);
			else headers.set(key, value);
		}
	}
	return new Request(url, {
		method,
		headers,
		body: method === 'GET' || method === 'HEAD' ? undefined : rawBody,
	});
}

function createSqliteStore(): { store: BrowserQuotaStore; db: DatabaseSync } {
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
	return { store, db };
}

function createSqliteQuotaEnv(overrides?: Partial<Env>): {
	env: Env;
	store: BrowserQuotaStore;
	db: DatabaseSync;
	calls: BrowserQuickActionPayload[];
	setBrowserHandler: (fn: (payload: BrowserQuickActionPayload) => Promise<Response>) => void;
	setQuotaInterceptor: (fn?: (pathname: string, body: Record<string, unknown>) => Response | Promise<Response> | null) => void;
} {
	const { store, db } = createSqliteStore();
	const calls: BrowserQuickActionPayload[] = [];
	let quotaInterceptor: ((pathname: string, body: Record<string, unknown>) => Response | Promise<Response> | null) | undefined;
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
			const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
			if (quotaInterceptor) {
				const intercepted = await quotaInterceptor(url.pathname, body);
				if (intercepted !== null) return intercepted;
			}
			if (url.pathname === '/reserve') {
				return new Response(JSON.stringify(store.reserve({
					reservationId: String(body.reservationId ?? ''),
					date: String(body.date ?? ''),
					reserveMs: Number(body.reserveMs ?? 0),
					limitMs: Number(body.limitMs ?? 0),
					maxConcurrency: Number(body.maxConcurrency ?? 2),
					nowMs: Number(body.nowMs ?? Date.now()),
					staleAfterMs: Number(body.staleAfterMs ?? 60_000),
				})), {
					status: 200,
					headers: { 'content-type': 'application/json' },
				});
			}
			if (url.pathname === '/finalize') {
				return new Response(JSON.stringify(store.finalize({
					reservationId: String(body.reservationId ?? ''),
					date: String(body.date ?? ''),
					actualMs: Number(body.actualMs ?? 0),
					limitMs: Number(body.limitMs ?? 0),
				})), {
					status: 200,
					headers: { 'content-type': 'application/json' },
				});
			}
			return new Response('not found', { status: 404 });
		},
	};

	const env: Env = {
		SHARED_SECRET: SECRET,
		TIMESTAMP_WINDOW_MS: '300000',
		DAILY_BROWSER_SECONDS: '480',
		MAX_HEAD_BYTES: '131072',
		GOTO_TIMEOUT_MS: '10000',
		MAX_CONCURRENCY: '2',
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
		...overrides,
	};

	return {
		env,
		store,
		db,
		calls,
		setBrowserHandler: (fn) => {
			handler = fn;
		},
		setQuotaInterceptor: (fn) => {
			quotaInterceptor = fn;
		},
	};
}

describe('url-guard', () => {
	test('公開 https URL を許可し、非 https / userinfo / 非公開 IP / 予約域 / 内部ホストを拒否する', () => {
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
			'https://192.88.99.1/',
			'https://0.0.0.0/',
			'https://[::1]/',
			'https://[::7f00:1]/',
			'https://[fc00::1]/',
			'https://[fe80::1]/',
			'https://[fec0::1]/',
			'https://[2001:10::1]/',
			'https://[2001:20::1]/',
			'https://[::ffff:127.0.0.1]/',
			'https://[::ffff:192.168.1.10]/',
			'https://[64:ff9b::c0a8:101]/',
			'https://[64:ff9b:1::1]/',
			'https://[2001:db8::1]/',
			'https://192.31.196.1/',
			'https://192.52.193.1/',
			'https://192.175.48.1/',
			'https://[::ffff:192.31.196.1]/',
			'https://[::ffff:192.52.193.1]/',
			'https://[::ffff:192.175.48.1]/',
			'https://[::ffff:0:127.0.0.1]/',
			'https://[::ffff:0:169.254.169.254]/',
			'https://[2001:2::1]/',
			'https://[2001:3::1]/',
			'https://[2001:4:112::1]/',
			'https://[2001:30::1]/',
			'https://[2001:1ff:ffff::1]/',
			'https://[2620:4f:8000::1]/',
			'https://[3fff::1]/',
			'https://[3fff:fff::1]/',
			'https://[5f00::1]/',
		];
		for (const url of rejected) {
			expect(validateTargetUrl(url).ok, url).toBe(false);
		}

		const allowed = [
			'https://192.31.197.1/',
			'https://192.52.194.1/',
			'https://192.175.49.1/',
			'https://[2001:200::1]/',
			'https://[2620:4f:8001::1]/',
			'https://[3fff:1000::1]/',
			'https://[5f01::1]/',
		];
		for (const url of allowed) {
			expect(validateTargetUrl(url).ok, url).toBe(true);
		}
	});
});

describe('extractHeadMetadata', () => {
	test('巨大なインライン script/style の後ろにある og:title と base href を抽出し、偽タグや不要 link/SVG title を除外する', () => {
		const bigScript = `<script>var x = "${'a'.repeat(200_000)}"; var fake = '<meta property="og:title" content="FAKE"></head>';</script>`;
		const bigStyle = `<style>/* ${'b'.repeat(50_000)} */</style>`;
		const html = [
			'<!DOCTYPE html><html><head>',
			'<base href="https://example.com/sub/">',
			'<base href="https://evil.example/ignored/">',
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
		expect(out).toContain('<base href="https://example.com/sub/">');
		expect(out).not.toContain('evil.example');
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
	test('原子的予約・実測差分補正・残り枠不足拒否・同時実行上限・孤立予約回収が動く', () => {
		const { store, db } = createSqliteStore();
		const now = 1_700_000_000_000;

		// limit 10000, reserve 4000 x 2 は通り、3 件目は同時実行上限で拒否
		const r1 = store.reserve({ reservationId: 'r1', date: '2026-05-01', reserveMs: 4000, limitMs: 10_000, maxConcurrency: 2, nowMs: now, staleAfterMs: 60_000 });
		const r2 = store.reserve({ reservationId: 'r2', date: '2026-05-01', reserveMs: 4000, limitMs: 10_000, maxConcurrency: 2, nowMs: now, staleAfterMs: 60_000 });
		const r3 = store.reserve({ reservationId: 'r3', date: '2026-05-01', reserveMs: 1000, limitMs: 10_000, maxConcurrency: 2, nowMs: now, staleAfterMs: 60_000 });
		expect(r1.allowed).toBe(true);
		expect(r2.allowed).toBe(true);
		expect(r3.allowed).toBe(false);
		expect(r3.reason).toBe('concurrency_limit');

		// r1 が実測 1500ms で確定すると 4000 -> 1500 に補正され、累計 5500ms になる
		const f1 = store.finalize({ reservationId: 'r1', date: '2026-05-01', actualMs: 1500, limitMs: 10_000 });
		expect(f1.used_ms).toBe(5500);

		// 残り 4500ms に対して 10000ms の予約は拒否（日次上限超過防止）
		const over = store.reserve({ reservationId: 'r4', date: '2026-05-01', reserveMs: 10_000, limitMs: 10_000, maxConcurrency: 2, nowMs: now, staleAfterMs: 60_000 });
		expect(over.allowed).toBe(false);
		expect(over.reason).toBe('daily_limit_exceeded');

		// 期限切れの r2 はスロットのみ回収され、先行加算分は維持される
		const afterStale = store.reserve({ reservationId: 'r5', date: '2026-05-01', reserveMs: 2000, limitMs: 10_000, maxConcurrency: 2, nowMs: now + 61_000, staleAfterMs: 60_000 });
		expect(afterStale.allowed).toBe(true);
		expect(afterStale.used_ms).toBe(7500);
		db.close();
	});

	test('日付跨ぎで遅れて完了した finalize が翌日分の行を削除しない', () => {
		const { store, db } = createSqliteStore();
		const now = 1_700_000_000_000;

		store.reserve({ reservationId: 'day1', date: '2026-05-01', reserveMs: 3000, limitMs: 20_000, maxConcurrency: 2, nowMs: now, staleAfterMs: 60_000 });
		store.reserve({ reservationId: 'day2', date: '2026-05-02', reserveMs: 4000, limitMs: 20_000, maxConcurrency: 2, nowMs: now + 1000, staleAfterMs: 60_000 });
		store.finalize({ reservationId: 'day2', date: '2026-05-02', actualMs: 2500, limitMs: 20_000 });

		// day2 の finalize で 2026-05-01 は掃除済み。その後に遅れて届いた day1 の finalize が翌日分を消さないことを確認
		store.finalize({ reservationId: 'day1', date: '2026-05-01', actualMs: 1000, limitMs: 20_000 });

		const rows = db.prepare('SELECT utc_date, used_ms FROM daily_usage ORDER BY utc_date').all();
		expect(rows).toEqual([
			{ utc_date: '2026-05-02', used_ms: 2500 },
		]);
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

	test('認証・メソッド・クエリ・ボディ検証・URL ガード違反はすべて 403', async () => {
		const { env, db, calls } = createSqliteQuotaEnv();
		const target = 'https://example.com/';
		const rawBody = JSON.stringify({ url: target });
		const ts = Date.now();

		// GET /render は廃止して 403、クエリ付き POST /render も 403
		expect((await worker.fetch(
			makeRenderRequest(rawBody, ts, {
				method: 'GET',
				url: `https://worker.example/render?url=${encodeURIComponent(target)}`,
			}),
			env,
		)).status).toBe(403);
		expect((await worker.fetch(
			makeRenderRequest(rawBody, ts, {
				url: `https://worker.example/render?url=${encodeURIComponent(target)}`,
			}),
			env,
		)).status).toBe(403);

		// ヘッダ欠落・署名不一致・ボディ 1 文字改ざん・期限切れ
		expect((await worker.fetch(new Request('https://worker.example/render', { method: 'POST' }), env)).status).toBe(403);
		expect((await worker.fetch(makeRenderRequest(rawBody, ts, { sig: 'bad' }), env)).status).toBe(403);
		expect((await worker.fetch(
			makeRenderRequest(`${rawBody} `, ts, { sig: sign(rawBody, ts) }),
			env,
		)).status).toBe(403);
		const oldTs = ts - 400_000;
		expect((await worker.fetch(makeRenderRequest(rawBody, oldTs), env)).status).toBe(403);

		// content-type / content-length / 上限超過（宣言・実ストリームとも）
		expect((await worker.fetch(
			makeRenderRequest(rawBody, ts, { headers: { 'content-type': 'text/plain' } }),
			env,
		)).status).toBe(403);
		expect((await worker.fetch(
			makeRenderRequest(rawBody, ts, { headers: { 'content-length': undefined } }),
			env,
		)).status).toBe(403);
		const oversizedBody = JSON.stringify({ url: `https://example.com/${'a'.repeat(8 * 1024)}` });
		expect((await worker.fetch(makeRenderRequest(oversizedBody, ts), env)).status).toBe(403);
		const spoofedStream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(oversizedBody));
				controller.close();
			},
		});
		expect((await worker.fetch(
			new Request('https://worker.example/render', {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					'content-length': '10',
					'x-summaly-sig': sign(oversizedBody, ts),
					'x-summaly-ts': String(ts),
				},
				body: spoofedStream,
				duplex: 'half',
			} as RequestInit & { duplex: 'half' }),
			env,
		)).status).toBe(403);

		// 有効署名でも JSON 不正・url 欠如・url が文字列以外
		for (const badBody of ['not-json', '{}', '{"url":123}', '[]']) {
			expect((await worker.fetch(makeRenderRequest(badBody, ts), env)).status, badBody).toBe(403);
		}

		// URL ガード違反
		for (const bad of ['http://example.com/', 'https://u:p@example.com/', 'https://192.168.1.10/']) {
			expect((await worker.fetch(makeRenderRequest(JSON.stringify({ url: bad }), ts), env)).status, bad).toBe(403);
		}

		// 正常系
		const okRes = await worker.fetch(makeRenderRequest(rawBody, ts), env);
		expect(okRes.status).toBe(200);
		expect(calls).toHaveLength(1);
		db.close();
	});

	test('console.log / console.error および DO 呼び出しに対象 URL が一切出ない', async () => {
		const { env, db, setBrowserHandler, setQuotaInterceptor } = createSqliteQuotaEnv();
		const capturedLogs: string[] = [];
		const origLog = console.log;
		const origError = console.error;
		const quotaBodies: string[] = [];

		console.log = (...args: unknown[]) => {
			capturedLogs.push(args.map(a => String(a)).join(' '));
		};
		console.error = (...args: unknown[]) => {
			capturedLogs.push(args.map(a => String(a)).join(' '));
		};

		const secretToken = 'unique-leak-check-98765';
		const secretPrivToken = 'secret-priv-98765';
		const secretUrl = `https://example.com/secret-path?token=${secretToken}`;
		const privUrl = `https://192.168.1.10/${secretPrivToken}`;
		const ts = Date.now();

		try {
			setQuotaInterceptor((_pathname, body) => {
				quotaBodies.push(JSON.stringify(body));
				return null;
			});

			// 1) 成功 (200)
			expect((await worker.fetch(makeRenderRequest(JSON.stringify({ url: secretUrl }), ts), env)).status).toBe(200);

			// 2) 各種 403（署名不一致・URL ガード違反・不正 JSON・GET /render）
			expect((await worker.fetch(makeRenderRequest(JSON.stringify({ url: secretUrl }), ts, { sig: 'wrong' }), env)).status).toBe(403);
			expect((await worker.fetch(makeRenderRequest(JSON.stringify({ url: privUrl }), ts), env)).status).toBe(403);
			expect((await worker.fetch(makeRenderRequest(`{bad:${secretToken}`, ts), env)).status).toBe(403);
			expect((await worker.fetch(
				makeRenderRequest('', ts, { method: 'GET', url: 'https://worker.example/render' }),
				env,
			)).status).toBe(403);

			// 3) Browser Run 例外（例外 message に対象 URL を含める）
			setBrowserHandler(async () => {
				throw new Error(`Navigation failed for ${secretUrl}`);
			});
			expect((await worker.fetch(makeRenderRequest(JSON.stringify({ url: secretUrl }), ts), env)).status).toBe(502);

			// 4) 上流 500
			setBrowserHandler(async () => new Response(`fail ${secretUrl}`, { status: 500 }));
			expect((await worker.fetch(makeRenderRequest(JSON.stringify({ url: secretUrl }), ts), env)).status).toBe(502);

			// 5) DO /reserve 障害 (503)
			setQuotaInterceptor((pathname) => pathname === '/reserve' ? new Response(`boom ${secretUrl}`, { status: 500 }) : null);
			expect((await worker.fetch(makeRenderRequest(JSON.stringify({ url: secretUrl }), ts), env)).status).toBe(503);
		} finally {
			console.log = origLog;
			console.error = origError;
			db.close();
		}

		expect(capturedLogs.length).toBeGreaterThan(0);
		expect(quotaBodies.length).toBeGreaterThan(0);
		const forbiddenSubstrings = [
			secretUrl,
			encodeURIComponent(secretUrl),
			secretToken,
			privUrl,
			encodeURIComponent(privUrl),
			secretPrivToken,
		];
		for (const line of [...capturedLogs, ...quotaBodies]) {
			for (const needle of forbiddenSubstrings) {
				expect(line).not.toContain(needle);
			}
		}
	});

	test('quickAction に waitForSelector を渡さず domcontentloaded と timeout を指定し、抽出結果と browser_ms を返す', async () => {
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
		const res = await worker.fetch(makeRenderRequest(JSON.stringify({ url: target }), ts), env);
		expect(res.status).toBe(200);
		expect(calls).toHaveLength(1);
		expect(calls[0]).toEqual({
			url: 'https://example.com/page',
			rejectResourceTypes: ['image', 'font', 'media'],
			gotoOptions: { waitUntil: 'domcontentloaded', timeout: 10_000 },
		});
		expect('waitForSelector' in (calls[0] as unknown as Record<string, unknown>)).toBe(false);

		const body = await res.json() as { status: number; final_url: string; head_html: string; browser_ms: number };
		expect(body.status).toBe(200);
		expect(body.final_url).toBe('https://example.com/final');
		expect(body.browser_ms).toBe(2345);
		expect(body.head_html).toContain('<meta property="og:title" content="Rendered">');
		db.close();
	});

	test('残り 1 秒に並列 3 件来ても原子的予約で上限を超過せず、超過分は quickAction を呼ばない', async () => {
		const { env, db, calls, store } = createSqliteQuotaEnv({
			DAILY_BROWSER_SECONDS: '10',
			GOTO_TIMEOUT_MS: '1000',
			MAX_CONCURRENCY: '2',
		});
		const today = new Date().toISOString().slice(0, 10);
		// 残り枠 1000ms を用意
		store.reserve({ reservationId: 'pre', date: today, reserveMs: 9000, limitMs: 10_000, maxConcurrency: 2, nowMs: Date.now(), staleAfterMs: 60_000 });
		store.finalize({ reservationId: 'pre', date: today, actualMs: 9000, limitMs: 10_000 });

		const ts = Date.now();
		const req = (url: string) => worker.fetch(makeRenderRequest(JSON.stringify({ url }), ts), env);
		const results = await Promise.all([
			req('https://example.com/a'),
			req('https://example.com/b'),
			req('https://example.com/c'),
		]);
		expect(calls).toHaveLength(1);
		expect(results.filter(r => r.status === 200)).toHaveLength(1);
		expect(results.filter(r => r.status === 429)).toHaveLength(2);
		db.close();
	});

	test('DO /reserve 障害は 503 quota_unavailable で fail-close し、/finalize 障害は描画結果を維持する', async () => {
		const { env, db, calls, setQuotaInterceptor } = createSqliteQuotaEnv();
		const target = 'https://example.com/do-err';
		const ts = Date.now();

		setQuotaInterceptor((pathname) => pathname === '/reserve' ? new Response('boom', { status: 500 }) : null);
		const reserveFail = await worker.fetch(makeRenderRequest(JSON.stringify({ url: target }), ts), env);
		expect(reserveFail.status).toBe(503);
		expect(await reserveFail.json()).toEqual({ error: 'quota_unavailable' });
		expect(calls).toHaveLength(0);

		setQuotaInterceptor((pathname) => pathname === '/finalize' ? new Response('boom', { status: 500 }) : null);
		const finalizeFail = await worker.fetch(makeRenderRequest(JSON.stringify({ url: target }), ts), env);
		expect(finalizeFail.status).toBe(200);
		expect(calls).toHaveLength(1);
		db.close();
	});

	test('不正な x-browser-final-url / meta.finalUrl は head_html を返さず 502 final_url_rejected にする', async () => {
		const { env, db, setBrowserHandler } = createSqliteQuotaEnv();
		const target = 'https://example.com/redir';
		const ts = Date.now();

		setBrowserHandler(async () => new Response('<html><head><title>Secret</title></head></html>', {
			status: 200,
			headers: {
				'content-type': 'text/html',
				'x-browser-final-url': 'http://internal.example/',
			},
		}));
		const headerRes = await worker.fetch(makeRenderRequest(JSON.stringify({ url: target }), ts), env);
		expect(headerRes.status).toBe(502);
		const headerBody = await headerRes.json() as { error: string; head_html?: string };
		expect(headerBody.error).toBe('final_url_rejected');
		expect(headerBody.head_html).toBeUndefined();

		setBrowserHandler(async () => new Response(JSON.stringify({
			success: true,
			result: '<html><head><title>Secret</title></head></html>',
			meta: { finalUrl: 'https://127.0.0.1/admin' },
		}), {
			status: 200,
			headers: { 'content-type': 'application/json' },
		}));
		const metaRes = await worker.fetch(makeRenderRequest(JSON.stringify({ url: target }), ts), env);
		expect(metaRes.status).toBe(502);
		const metaBody = await metaRes.json() as { error: string; head_html?: string };
		expect(metaBody.error).toBe('final_url_rejected');
		expect(metaBody.head_html).toBeUndefined();
		db.close();
	});

	test('上流 quickAction の 429 は明確な日次上限文言のみ daily_limit_exceeded とし、曖昧なものは rate_limited に倒す', async () => {
		const { env, db, setBrowserHandler } = createSqliteQuotaEnv();
		const target = 'https://example.com/rl';
		const ts = Date.now();
		const call = () => worker.fetch(makeRenderRequest(JSON.stringify({ url: target }), ts), env);

		setBrowserHandler(async () => new Response(JSON.stringify({ errors: [{ code: 2001, message: 'Rate limit exceeded' }] }), {
			status: 429,
			headers: { 'retry-after': '12' },
		}));
		expect(await (await call()).json()).toEqual({ error: 'rate_limited', retry_after_sec: 12 });

		setBrowserHandler(async () => new Response('Quota exceeded', { status: 429 }));
		expect(await (await call()).json()).toEqual({ error: 'rate_limited', retry_after_sec: 10 });

		setBrowserHandler(async () => new Response('', { status: 429 }));
		expect(await (await call()).json()).toEqual({ error: 'rate_limited', retry_after_sec: 10 });

		setBrowserHandler(async () => new Response('Browser time limit exceeded for today', { status: 429 }));
		const dailyBody = await (await call()).json() as { error: string };
		expect(dailyBody.error).toBe('daily_limit_exceeded');
		db.close();
	});
	test('クエリ付き・未知のパスの要求はログを 1 行も出さずに 403 にする', async () => {
		const { env, db, calls } = createSqliteQuotaEnv();
		const captured: string[] = [];
		const origLog = console.log;
		const origError = console.error;
		console.log = (...args: unknown[]) => { captured.push(args.map(a => String(a)).join(' ')); };
		console.error = (...args: unknown[]) => { captured.push(args.map(a => String(a)).join(' ')); };
		const target = 'https://example.com/private?token=leak-check-24-5';
		const rawBody = JSON.stringify({ url: target });
		const ts = Date.now();
		try {
			const requests = [
				// 古い summaly の呼び出し方
				makeRenderRequest('', ts, { method: 'GET', url: `https://worker.example/render?url=${encodeURIComponent(target)}` }),
				makeRenderRequest(rawBody, ts, { url: `https://worker.example/render?url=${encodeURIComponent(target)}` }),
				new Request(`https://worker.example/health?url=${encodeURIComponent(target)}`),
				new Request(`https://worker.example/${encodeURIComponent(target)}`),
				makeRenderRequest(rawBody, ts, { url: 'https://worker.example/render/extra' }),
			];
			for (const req of requests) {
				expect((await worker.fetch(req, env)).status, req.url).toBe(403);
			}
		} finally {
			console.log = origLog;
			console.error = origError;
		}
		expect(captured).toEqual([]);
		expect(calls).toHaveLength(0);
		db.close();
	});

	test('拒否の理由: 各ケースが想定どおりの検査で 403 になる', async () => {
		const { env, db } = createSqliteQuotaEnv();
		const reasons: string[] = [];
		const origLog = console.log;
		console.log = (...args: unknown[]) => {
			if (args[0] === '[forbidden]') reasons.push(String(args[1]));
		};
		const rawBody = JSON.stringify({ url: 'https://example.com/' });
		const ts = Date.now();
		const streamRequest = (body: string, declaredLength: number): Request => new Request('https://worker.example/render', {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				'content-length': String(declaredLength),
				'x-summaly-sig': sign(body, ts),
				'x-summaly-ts': String(ts),
			},
			body: new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new TextEncoder().encode(body));
					controller.close();
				},
			}),
			duplex: 'half',
		} as RequestInit & { duplex: 'half' });
		const cases: Array<[string, Request]> = [
			['method not allowed', makeRenderRequest('', ts, { method: 'GET' })],
			['missing required headers', makeRenderRequest(rawBody, ts, { headers: { 'x-summaly-sig': undefined } })],
			['timestamp out of window', makeRenderRequest(rawBody, ts - 400_000)],
			['invalid content-type', makeRenderRequest(rawBody, ts, { headers: { 'content-type': 'text/plain' } })],
			['missing or invalid content-length', makeRenderRequest(rawBody, ts, { headers: { 'content-length': undefined } })],
			['body too large', makeRenderRequest(JSON.stringify({ url: `https://example.com/${'a'.repeat(8 * 1024)}` }), ts)],
			// 上限内で宣言と実際の長さが違う（短い・長い）
			['content-length mismatch', streamRequest(rawBody, rawBody.length + 20)],
			['content-length mismatch', streamRequest(rawBody, rawBody.length - 5)],
			['signature mismatch', makeRenderRequest(`${rawBody} `, ts, { sig: sign(rawBody, ts) })],
			['invalid json body', makeRenderRequest('not-json', ts)],
			['invalid url field', makeRenderRequest('{"url":123}', ts)],
			['https only', makeRenderRequest(JSON.stringify({ url: 'http://example.com/' }), ts)],
		];
		try {
			for (const [expected, req] of cases) {
				reasons.length = 0;
				expect((await worker.fetch(req, env)).status, expected).toBe(403);
				expect(reasons, expected).toEqual([expected]);
			}
		} finally {
			console.log = origLog;
		}
		db.close();
	});
});
