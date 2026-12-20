/**
 * SQLite ベース Durable Object で UTC 日ごとのブラウザ実行時間を累積管理する。
 * `BrowserQuotaStore` は SQLite インターフェースのみに依存させ、Node テストから `node:sqlite` で検証できる。
 */

export interface SqlCursorLike<T> {
	toArray(): T[];
}

export interface SqlStorageLike {
	exec<T extends Record<string, string | number | ArrayBuffer | null>>(
		query: string,
		...bindings: unknown[]
	): SqlCursorLike<T>;
}

export interface QuotaCheckResult {
	allowed: boolean;
	used_ms: number;
	limit_ms: number;
	remaining_ms: number;
	utc_date: string;
}

export interface QuotaRecordResult {
	used_ms: number;
	limit_ms: number;
	remaining_ms: number;
	exceeded: boolean;
	utc_date: string;
}

export class BrowserQuotaStore {
	private readonly sql: SqlStorageLike;

	constructor(sql: SqlStorageLike) {
		this.sql = sql;
		this.sql.exec(
			`CREATE TABLE IF NOT EXISTS daily_usage (
				utc_date TEXT PRIMARY KEY,
				used_ms INTEGER NOT NULL DEFAULT 0
			)`,
		);
	}

	private readUsedMs(utcDate: string): number {
		const rows = this.sql.exec<{ used_ms: number }>(
			'SELECT used_ms FROM daily_usage WHERE utc_date = ?',
			utcDate,
		).toArray();
		if (rows.length === 0) return 0;
		const val = Number(rows[0].used_ms);
		return Number.isFinite(val) && val > 0 ? val : 0;
	}

	check(utcDate: string, limitMs: number): QuotaCheckResult {
		const safeLimit = Math.max(0, Math.round(limitMs));
		const used = this.readUsedMs(utcDate);
		const remaining = Math.max(0, safeLimit - used);
		return {
			allowed: used < safeLimit,
			used_ms: used,
			limit_ms: safeLimit,
			remaining_ms: remaining,
			utc_date: utcDate,
		};
	}

	record(utcDate: string, addMs: number, limitMs: number): QuotaRecordResult {
		const safeAdd = Number.isFinite(addMs) && addMs > 0 ? Math.round(addMs) : 0;
		const safeLimit = Math.max(0, Math.round(limitMs));

		if (safeAdd > 0) {
			this.sql.exec(
				`INSERT INTO daily_usage (utc_date, used_ms) VALUES (?, ?)
				 ON CONFLICT(utc_date) DO UPDATE SET used_ms = used_ms + excluded.used_ms`,
				utcDate,
				safeAdd,
			);
		}
		// 古い日付の行を掃除してストレージ肥大を防ぐ
		this.sql.exec('DELETE FROM daily_usage WHERE utc_date != ?', utcDate);

		const used = this.readUsedMs(utcDate);
		const remaining = Math.max(0, safeLimit - used);
		return {
			used_ms: used,
			limit_ms: safeLimit,
			remaining_ms: remaining,
			exceeded: used >= safeLimit,
			utc_date: utcDate,
		};
	}
}

export class BrowserQuotaDO {
	private readonly store: BrowserQuotaStore;

	constructor(state: DurableObjectState, _env: unknown) {
		this.store = new BrowserQuotaStore(state.storage.sql);
	}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (request.method !== 'POST') {
			return jsonResponse({ error: 'method_not_allowed' }, 405);
		}

		let body: { date?: unknown; limitMs?: unknown; addMs?: unknown };
		try {
			body = await request.json() as { date?: unknown; limitMs?: unknown; addMs?: unknown };
		} catch {
			return jsonResponse({ error: 'invalid_json' }, 400);
		}

		const date = typeof body.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date)
			? body.date
			: new Date().toISOString().slice(0, 10);
		const limitMs = typeof body.limitMs === 'number' && Number.isFinite(body.limitMs)
			? body.limitMs
			: 0;

		if (url.pathname === '/check') {
			return jsonResponse(this.store.check(date, limitMs), 200);
		}
		if (url.pathname === '/record') {
			const addMs = typeof body.addMs === 'number' && Number.isFinite(body.addMs)
				? body.addMs
				: 0;
			return jsonResponse(this.store.record(date, addMs, limitMs), 200);
		}
		return jsonResponse({ error: 'not_found' }, 404);
	}
}

function jsonResponse(payload: unknown, status: number): Response {
	return new Response(JSON.stringify(payload), {
		status,
		headers: {
			'content-type': 'application/json',
			'cache-control': 'no-store',
		},
	});
}
