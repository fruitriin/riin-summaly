/**
 * SQLite ベース Durable Object で UTC 日ごとのブラウザ実行時間と同時実行数を原子的に管理する。
 * `BrowserQuotaStore` は最小 SQLite インターフェースのみに依存させ、Node テストから `node:sqlite` で検証できる。
 */

import type { DurableObjectStateLike, SqlStorageLike } from './types';

export type { SqlCursorLike, SqlStorageLike } from './types';

export interface QuotaReserveParams {
	reservationId: string;
	date: string;
	reserveMs: number;
	limitMs: number;
	maxConcurrency: number;
	nowMs: number;
	staleAfterMs: number;
}

export interface QuotaReserveResult {
	allowed: boolean;
	reason?: 'daily_limit_exceeded' | 'concurrency_limit';
	reservation_id?: string;
	reserved_ms?: number;
	active?: number;
	max_concurrency?: number;
	used_ms: number;
	limit_ms: number;
	remaining_ms: number;
	utc_date: string;
}

export interface QuotaFinalizeParams {
	reservationId: string;
	date: string;
	actualMs: number;
	limitMs: number;
}

export interface QuotaFinalizeResult {
	used_ms: number;
	limit_ms: number;
	remaining_ms: number;
	exceeded: boolean;
	utc_date: string;
}

const DEFAULT_MAX_CONCURRENCY = 2;
const DEFAULT_STALE_AFTER_MS = 60_000;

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
		this.sql.exec(
			`CREATE TABLE IF NOT EXISTS active_reservations (
				reservation_id TEXT PRIMARY KEY,
				utc_date TEXT NOT NULL,
				reserved_ms INTEGER NOT NULL,
				created_at_ms INTEGER NOT NULL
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

	private readActiveCount(): number {
		const rows = this.sql.exec<{ cnt: number }>(
			'SELECT COUNT(*) AS cnt FROM active_reservations',
		).toArray();
		if (rows.length === 0) return 0;
		const val = Number(rows[0].cnt);
		return Number.isFinite(val) && val > 0 ? val : 0;
	}

	/**
	 * 同時実行数と日次上限を検査し、見積もり時間を先行加算した予約を原子的に確保する。
	 */
	reserve(params: QuotaReserveParams): QuotaReserveResult {
		const safeLimit = Math.max(0, Math.round(params.limitMs));
		const safeReserve = Number.isFinite(params.reserveMs) && params.reserveMs > 0
			? Math.round(params.reserveMs)
			: 0;
		const safeMaxConcurrency = Number.isFinite(params.maxConcurrency) && params.maxConcurrency > 0
			? Math.floor(params.maxConcurrency)
			: DEFAULT_MAX_CONCURRENCY;
		const safeStaleAfter = Number.isFinite(params.staleAfterMs) && params.staleAfterMs > 0
			? Math.round(params.staleAfterMs)
			: DEFAULT_STALE_AFTER_MS;

		// 異常終了で finalize されなかった予約はスロットのみ解放し、先行加算分は保守的に消費扱いを維持する
		this.sql.exec(
			'DELETE FROM active_reservations WHERE created_at_ms <= ?',
			params.nowMs - safeStaleAfter,
		);

		const used = this.readUsedMs(params.date);
		const active = this.readActiveCount();
		if (active >= safeMaxConcurrency) {
			return {
				allowed: false,
				reason: 'concurrency_limit',
				active,
				max_concurrency: safeMaxConcurrency,
				used_ms: used,
				limit_ms: safeLimit,
				remaining_ms: Math.max(0, safeLimit - used),
				utc_date: params.date,
			};
		}

		if (used + safeReserve > safeLimit || (safeReserve === 0 && used >= safeLimit)) {
			return {
				allowed: false,
				reason: 'daily_limit_exceeded',
				used_ms: used,
				limit_ms: safeLimit,
				remaining_ms: Math.max(0, safeLimit - used),
				utc_date: params.date,
			};
		}

		if (safeReserve > 0) {
			this.sql.exec(
				`INSERT INTO daily_usage (utc_date, used_ms) VALUES (?, ?)
				 ON CONFLICT(utc_date) DO UPDATE SET used_ms = used_ms + excluded.used_ms`,
				params.date,
				safeReserve,
			);
		}
		this.sql.exec(
			`INSERT INTO active_reservations (reservation_id, utc_date, reserved_ms, created_at_ms)
			 VALUES (?, ?, ?, ?)`,
			params.reservationId,
			params.date,
			safeReserve,
			params.nowMs,
		);

		const nextUsed = used + safeReserve;
		return {
			allowed: true,
			reservation_id: params.reservationId,
			reserved_ms: safeReserve,
			active: active + 1,
			max_concurrency: safeMaxConcurrency,
			used_ms: nextUsed,
			limit_ms: safeLimit,
			remaining_ms: Math.max(0, safeLimit - nextUsed),
			utc_date: params.date,
		};
	}

	/**
	 * 予約を確定して実測時間との差分で予約日の使用量を補正し、スロットを解放する。
	 */
	finalize(params: QuotaFinalizeParams): QuotaFinalizeResult {
		const safeActual = Number.isFinite(params.actualMs) && params.actualMs > 0
			? Math.round(params.actualMs)
			: 0;
		const safeLimit = Math.max(0, Math.round(params.limitMs));

		const rows = this.sql.exec<{ utc_date: string; reserved_ms: number }>(
			'SELECT utc_date, reserved_ms FROM active_reservations WHERE reservation_id = ?',
			params.reservationId,
		).toArray();

		let targetDate = params.date;
		if (rows.length > 0) {
			targetDate = rows[0].utc_date;
			const reservedMs = Math.max(0, Math.round(Number(rows[0].reserved_ms) || 0));
			const delta = safeActual - reservedMs;
			if (delta !== 0) {
				this.sql.exec(
					'UPDATE daily_usage SET used_ms = MAX(0, used_ms + ?) WHERE utc_date = ?',
					delta,
					targetDate,
				);
			}
			this.sql.exec(
				'DELETE FROM active_reservations WHERE reservation_id = ?',
				params.reservationId,
			);
		}

		// 日付跨ぎの遅延完了が翌日分の行を消さないよう `<` で古い日付だけ掃除する
		this.sql.exec('DELETE FROM daily_usage WHERE utc_date < ?', params.date);

		const used = this.readUsedMs(targetDate);
		return {
			used_ms: used,
			limit_ms: safeLimit,
			remaining_ms: Math.max(0, safeLimit - used),
			exceeded: used >= safeLimit,
			utc_date: targetDate,
		};
	}
}

export class BrowserQuotaDO {
	private readonly store: BrowserQuotaStore;

	constructor(state: DurableObjectStateLike, _env: unknown) {
		this.store = new BrowserQuotaStore(state.storage.sql);
	}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (request.method !== 'POST') {
			return jsonResponse({ error: 'method_not_allowed' }, 405);
		}

		let body: {
			reservationId?: unknown;
			date?: unknown;
			reserveMs?: unknown;
			actualMs?: unknown;
			limitMs?: unknown;
			maxConcurrency?: unknown;
			nowMs?: unknown;
			staleAfterMs?: unknown;
		};
		try {
			body = await request.json() as typeof body;
		} catch {
			return jsonResponse({ error: 'invalid_json' }, 400);
		}

		const date = typeof body.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date)
			? body.date
			: new Date().toISOString().slice(0, 10);
		const limitMs = typeof body.limitMs === 'number' && Number.isFinite(body.limitMs)
			? body.limitMs
			: 0;
		const reservationId = typeof body.reservationId === 'string' && body.reservationId !== ''
			? body.reservationId
			: '';

		if (url.pathname === '/reserve') {
			if (reservationId === '') {
				return jsonResponse({ error: 'missing_reservation_id' }, 400);
			}
			const reserveMs = typeof body.reserveMs === 'number' && Number.isFinite(body.reserveMs)
				? body.reserveMs
				: 0;
			const maxConcurrency = typeof body.maxConcurrency === 'number' && Number.isFinite(body.maxConcurrency)
				? body.maxConcurrency
				: DEFAULT_MAX_CONCURRENCY;
			const nowMs = typeof body.nowMs === 'number' && Number.isFinite(body.nowMs)
				? body.nowMs
				: Date.now();
			const staleAfterMs = typeof body.staleAfterMs === 'number' && Number.isFinite(body.staleAfterMs)
				? body.staleAfterMs
				: DEFAULT_STALE_AFTER_MS;

			return jsonResponse(this.store.reserve({
				reservationId,
				date,
				reserveMs,
				limitMs,
				maxConcurrency,
				nowMs,
				staleAfterMs,
			}), 200);
		}

		if (url.pathname === '/finalize') {
			if (reservationId === '') {
				return jsonResponse({ error: 'missing_reservation_id' }, 400);
			}
			const actualMs = typeof body.actualMs === 'number' && Number.isFinite(body.actualMs)
				? body.actualMs
				: 0;
			return jsonResponse(this.store.finalize({
				reservationId,
				date,
				actualMs,
				limitMs,
			}), 200);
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
