/**
 * `/embed` エンドポイントのテスト。
 *
 * URL バリデーション・config gating・plugin dispatch・auto-fill・
 * CSP ヘッダ・`<script>` 検知・512 KiB 上限・例外ハンドリングを検証する。
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import fastify, { type FastifyInstance } from 'fastify';
import Summaly from '@/index.js';
import { plugins as builtinPlugins } from '@/plugins/index.js';

let app: FastifyInstance | null = null;

afterEach(async () => {
	vi.restoreAllMocks();
	if (app != null) {
		await app.close();
		app = null;
	}
});

/** fastify インスタンスを起動して Summaly プラグインを register する共通ヘルパ */
async function startApp(opts: {
	embedConfig?: { enabled: boolean; allowedPlugins: string[]; frameAncestors: string[] };
	allowedPlugins?: string[];
}) {
	app = fastify();
	const summalyOpts: Parameters<typeof Summaly>[1] = {
		embedConfig: opts.embedConfig,
		allowedPlugins: opts.allowedPlugins ?? [],
	};
	await new Promise<void>((resolve, reject) => {
		Summaly(app!, summalyOpts, (err) => err != null ? reject(err) : resolve());
	});
}

describe('/embed エンドポイント基盤', () => {
	test('embedConfig 未指定なら 404', async () => {
		await startApp({});
		const res = await app!.inject({ method: 'GET', url: '/embed?url=https://example.com/page' });
		expect(res.statusCode).toBe(404);
		expect(res.body).toBe('embed disabled');
		expect(res.headers['content-type']).toContain('text/plain');
	});

	test('embedConfig.enabled = false なら 404', async () => {
		await startApp({
			embedConfig: { enabled: false, allowedPlugins: [], frameAncestors: [] },
		});
		const res = await app!.inject({ method: 'GET', url: '/embed?url=https://example.com/page' });
		expect(res.statusCode).toBe(404);
		expect(res.body).toBe('embed disabled');
	});

	test('url クエリ未指定なら 400', async () => {
		await startApp({
			embedConfig: { enabled: true, allowedPlugins: ['google-drive'], frameAncestors: ['*'] },
		});
		const res = await app!.inject({ method: 'GET', url: '/embed' });
		expect(res.statusCode).toBe(400);
		expect(res.body).toBe('url query required');
	});

	test('不正な URL は 400', async () => {
		await startApp({
			embedConfig: { enabled: true, allowedPlugins: ['google-drive'], frameAncestors: ['*'] },
		});
		const res = await app!.inject({ method: 'GET', url: '/embed?url=not-a-url' });
		expect(res.statusCode).toBe(400);
		expect(res.body).toBe('invalid url');
	});

	test('http: スキームは 400 (https 限定)', async () => {
		await startApp({
			embedConfig: { enabled: true, allowedPlugins: ['google-drive'], frameAncestors: ['*'] },
		});
		const res = await app!.inject({ method: 'GET', url: '/embed?url=http://example.com/' });
		expect(res.statusCode).toBe(400);
		expect(res.body).toBe('https only');
	});

	test('javascript: スキームは 400', async () => {
		await startApp({
			embedConfig: { enabled: true, allowedPlugins: ['google-drive'], frameAncestors: ['*'] },
		});
		const res = await app!.inject({ method: 'GET', url: '/embed?url=javascript:alert(1)' });
		expect(res.statusCode).toBe(400);
	});

	test('data: スキームは 400', async () => {
		await startApp({
			embedConfig: { enabled: true, allowedPlugins: ['google-drive'], frameAncestors: ['*'] },
		});
		const res = await app!.inject({ method: 'GET', url: '/embed?url=data:text/html,<h1>x</h1>' });
		expect(res.statusCode).toBe(400);
	});

	test('対応プラグインが無い URL なら 404', async () => {
		await startApp({
			embedConfig: { enabled: true, allowedPlugins: ['nonexistent-plugin'], frameAncestors: ['*'] },
		});
		const res = await app!.inject({ method: 'GET', url: '/embed?url=https://example.com/page' });
		expect(res.statusCode).toBe(404);
		expect(res.body).toBe('no plugin matched');
	});

	test('未知クエリ (autoplay=1 等) は静かに無視される', async () => {
		await startApp({
			embedConfig: { enabled: true, allowedPlugins: ['nonexistent-plugin'], frameAncestors: ['*'] },
		});
		const res = await app!.inject({
			method: 'GET',
			url: '/embed?url=https://example.com/page&autoplay=1&auto_play=1',
		});
		expect(res.statusCode).toBe(404);
	});
});

describe('/embed 正常系・防御層 (renderEmbed dispatch)', () => {
	const driveUrl = 'https://drive.google.com/file/d/11osMpfxFZOwWH6m0MKevA5S8x4q4Bkt3/view';

	test('200 OK: HTML・セキュリティヘッダ・CSP (frame-ancestors + cspDirectives) を返す', async () => {
		const plugin = builtinPlugins.find(p => p.name === 'google-drive')!;
		vi.spyOn(plugin, 'renderEmbed').mockResolvedValueOnce({
			body: '<!DOCTYPE html><html><body><iframe src="https://drive.google.com/file/d/11osMpfxFZOwWH6m0MKevA5S8x4q4Bkt3/preview"></iframe></body></html>',
			width: 16,
			height: 9,
			cspDirectives: { 'frame-src': ['https://drive.google.com'] },
		});
		await startApp({
			embedConfig: {
				enabled: true,
				allowedPlugins: [],
				frameAncestors: ['https://misskey.example.com'],
			},
			allowedPlugins: ['google-drive'],
		});
		const res = await app!.inject({
			method: 'GET',
			url: `/embed?url=${encodeURIComponent(driveUrl)}&autoplay=1`,
		});
		expect(res.statusCode).toBe(200);
		expect(res.headers['content-type']).toContain('text/html');
		expect(res.headers['x-content-type-options']).toBe('nosniff');
		expect(res.headers['referrer-policy']).toBe('no-referrer');
		expect(res.headers['cache-control']).toBe('public, max-age=600');
		const csp = String(res.headers['content-security-policy']);
		expect(csp).toContain("default-src 'none'");
		expect(csp).toContain("font-src 'none'");
		expect(csp).toContain("base-uri 'none'");
		expect(csp).toContain("form-action 'none'");
		expect(csp).toContain('frame-src https://drive.google.com');
		expect(csp).toContain('frame-ancestors https://misskey.example.com');
		expect(res.body).toContain('<!DOCTYPE html>');
		expect(res.body).toContain('https://drive.google.com/file/d/11osMpfxFZOwWH6m0MKevA5S8x4q4Bkt3/preview');
	});

	test('embedConfig.allowedPlugins は opts.allowedPlugins から auto-fill され、呼び出し元オブジェクトを破壊しない', async () => {
		const plugin = builtinPlugins.find(p => p.name === 'google-drive')!;
		vi.spyOn(plugin, 'renderEmbed').mockResolvedValueOnce({
			body: '<!DOCTYPE html><html><body>ok</body></html>',
			width: 16,
			height: 9,
		});
		const originalEmbedConfig = {
			enabled: true,
			allowedPlugins: [] as string[],
			frameAncestors: ['https://misskey.example.com'],
		};
		await startApp({
			embedConfig: originalEmbedConfig,
			allowedPlugins: ['google-drive'],
		});
		expect(originalEmbedConfig.allowedPlugins).toEqual([]);
		const res = await app!.inject({
			method: 'GET',
			url: `/embed?url=${encodeURIComponent(driveUrl)}`,
		});
		expect(res.statusCode).toBe(200);
	});

	test('<script> を含む HTML を返した場合は defense-in-depth で 500 拒否', async () => {
		const plugin = builtinPlugins.find(p => p.name === 'google-drive')!;
		vi.spyOn(plugin, 'renderEmbed').mockResolvedValueOnce({
			body: '<!DOCTYPE html><html><body><script>alert(1)</script></body></html>',
			width: 16,
			height: 9,
		});
		await startApp({
			embedConfig: { enabled: true, allowedPlugins: [], frameAncestors: ['*'] },
			allowedPlugins: ['google-drive'],
		});
		const res = await app!.inject({
			method: 'GET',
			url: `/embed?url=${encodeURIComponent(driveUrl)}`,
		});
		expect(res.statusCode).toBe(500);
		expect(res.headers['content-type']).toContain('text/plain');
	});

	test('body が 512 KiB を超える場合は 500 拒否', async () => {
		const plugin = builtinPlugins.find(p => p.name === 'google-drive')!;
		vi.spyOn(plugin, 'renderEmbed').mockResolvedValueOnce({
			body: '<!DOCTYPE html><p>' + 'a'.repeat(512 * 1024 + 1) + '</p>',
			width: 16,
			height: 9,
		});
		await startApp({
			embedConfig: { enabled: true, allowedPlugins: [], frameAncestors: ['*'] },
			allowedPlugins: ['google-drive'],
		});
		const res = await app!.inject({
			method: 'GET',
			url: `/embed?url=${encodeURIComponent(driveUrl)}`,
		});
		expect(res.statusCode).toBe(500);
		expect(res.body).toBe('render failed');
	});

	test('renderEmbed が throw した場合は 500 plain text を返す', async () => {
		const plugin = builtinPlugins.find(p => p.name === 'google-drive')!;
		vi.spyOn(plugin, 'renderEmbed').mockRejectedValueOnce(new Error('upstream boom'));
		await startApp({
			embedConfig: { enabled: true, allowedPlugins: [], frameAncestors: ['*'] },
			allowedPlugins: ['google-drive'],
		});
		const res = await app!.inject({
			method: 'GET',
			url: `/embed?url=${encodeURIComponent(driveUrl)}`,
		});
		expect(res.statusCode).toBe(500);
		expect(res.headers['content-type']).toContain('text/plain');
		expect(res.body).toBe('render failed');
	});
});
