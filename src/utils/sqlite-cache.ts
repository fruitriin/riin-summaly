import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';

export const DEFAULT_SQLITE_CACHE_MAX_ENTRIES = 50000;
export const DEFAULT_SQLITE_FLUSH_DELAY_MS = 75;
export const DEFAULT_SQLITE_PRUNE_INTERVAL = 100;
export const SQLITE_CACHE_SCHEMA_VERSION = 1;
const DEFAULT_MAX_PENDING_BATCH = 500;
const SQLITE_BUSY_TIMEOUT_MS = 500;

const SCHEMA_DDL = `
	CREATE TABLE IF NOT EXISTS summary_cache (
		cache_key TEXT PRIMARY KEY,
		kind TEXT NOT NULL,
		payload TEXT NOT NULL,
		expires_at INTEGER NOT NULL,
		accessed_at INTEGER NOT NULL
	);
	CREATE INDEX IF NOT EXISTS idx_summary_cache_expires ON summary_cache(expires_at);
	CREATE INDEX IF NOT EXISTS idx_summary_cache_accessed ON summary_cache(accessed_at);
`;

function restrictDbFilePermissions(
	dbPath: string,
	warn: (action: string, err: unknown) => void,
): void {
	if (dbPath === ':memory:') {
		return;
	}
	for (const target of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
		if (target !== dbPath && !existsSync(target)) {
			continue;
		}
		try {
			chmodSync(target, 0o600);
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
				warn('chmod failed', e);
			}
		}
	}
}

export type SqliteCacheEntry<TSuccess = unknown, TError = unknown> =
	| { kind: 'success'; value: TSuccess }
	| { kind: 'error'; error: TError };

export type SqliteCacheHit<TEntry> = {
	entry: TEntry;
	remainingTtlMs: number;
};

export interface SqliteSummaryCacheOptions {
	path: string;
	maxEntries?: number;
	flushDelayMs?: number;
	pruneInterval?: number;
	maxPendingBatch?: number;
	now?: () => number;
}

type PendingWrite<TEntry> = {
	entry: TEntry;
	expiresAt: number;
	accessedAt: number;
};

type PreparedStatements = {
	get: StatementSync;
	upsert: StatementSync;
	touch: StatementSync;
	del: StatementSync;
	deleteExpired: StatementSync;
	count: StatementSync;
	evictLru: StatementSync;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * `node:sqlite` (`DatabaseSync`) ベースのオプトイン L2 永続キャッシュ。
 * 未設定時に `node:sqlite` をロードしないよう、`open()` 内の動的 import のみを使用する。
 * 書き込み・`accessed_at` 更新・期限切れ削除・追い出しはデバウンス付き単一トランザクションで batch flush する。
 */
export class SqliteSummaryCache<TEntry extends SqliteCacheEntry = SqliteCacheEntry> {
	private db: DatabaseSync | null;
	private stmts: PreparedStatements | null;
	private readonly dbPath: string;
	private readonly maxEntries: number;
	private readonly flushDelayMs: number;
	private readonly pruneInterval: number;
	private readonly maxPendingBatch: number;
	private readonly now: () => number;

	private readonly pendingWrites = new Map<string, PendingWrite<TEntry>>();
	private readonly pendingTouches = new Map<string, number>();
	private readonly pendingDeletes = new Set<string>();
	private flushTimer: ReturnType<typeof setTimeout> | null = null;
	private writesSincePrune = 0;
	private sidecarsCheckedAfterFlush = false;
	private warned = false;
	private closed = false;

	private constructor(
		db: DatabaseSync | null,
		stmts: PreparedStatements | null,
		options: SqliteSummaryCacheOptions,
		initialWarning = false,
	) {
		this.db = db;
		this.stmts = stmts;
		this.dbPath = options.path;
		this.maxEntries = options.maxEntries ?? DEFAULT_SQLITE_CACHE_MAX_ENTRIES;
		this.flushDelayMs = options.flushDelayMs ?? DEFAULT_SQLITE_FLUSH_DELAY_MS;
		this.pruneInterval = options.pruneInterval ?? DEFAULT_SQLITE_PRUNE_INTERVAL;
		this.maxPendingBatch = options.maxPendingBatch ?? DEFAULT_MAX_PENDING_BATCH;
		this.now = options.now ?? Date.now;
		this.warned = initialWarning;
	}

	static async open<TEntry extends SqliteCacheEntry = SqliteCacheEntry>(
		options: SqliteSummaryCacheOptions,
	): Promise<SqliteSummaryCache<TEntry>> {
		let db: DatabaseSync | null = null;
		let openWarned = false;
		const warnDuringOpen = (action: string, err: unknown): void => {
			if (openWarned) {
				return;
			}
			openWarned = true;
			const msg = err instanceof Error ? err.message : String(err);
			process.stderr.write(
				`[summaly][sqlite-cache] ${action} (subsequent errors suppressed): ${msg}\n`,
			);
		};
		try {
			if (options.path !== ':memory:') {
				mkdirSync(dirname(options.path), { recursive: true, mode: 0o700 });
			}
			const { DatabaseSync: SqliteDatabaseSync } = await import('node:sqlite');
			db = new SqliteDatabaseSync(options.path);
			db.exec('PRAGMA journal_mode = WAL;');
			db.exec('PRAGMA synchronous = NORMAL;');
			db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};`);
			const versionRow = db.prepare('PRAGMA user_version').get();
			const currentVersion =
				versionRow !== undefined && typeof versionRow.user_version === 'number'
					? versionRow.user_version
					: 0;
			if (currentVersion !== SQLITE_CACHE_SCHEMA_VERSION) {
				let inTx = false;
				try {
					db.exec('BEGIN IMMEDIATE');
					inTx = true;
					db.exec('DROP TABLE IF EXISTS summary_cache;');
					db.exec(SCHEMA_DDL);
					db.exec(`PRAGMA user_version = ${SQLITE_CACHE_SCHEMA_VERSION};`);
					db.exec('COMMIT');
					inTx = false;
				} catch (schemaErr) {
					if (inTx) {
						try {
							db.exec('ROLLBACK');
						} catch {
							// rollback 失敗は元のエラー報告に譲る
						}
					}
					throw schemaErr;
				}
			} else {
				db.exec(SCHEMA_DDL);
			}
			restrictDbFilePermissions(options.path, warnDuringOpen);
			const stmts: PreparedStatements = {
				get: db.prepare('SELECT kind, payload, expires_at FROM summary_cache WHERE cache_key = ?'),
				upsert: db.prepare(
					'INSERT INTO summary_cache (cache_key, kind, payload, expires_at, accessed_at) '
					+ 'VALUES (?, ?, ?, ?, ?) '
					+ 'ON CONFLICT(cache_key) DO UPDATE SET '
					+ 'kind = excluded.kind, payload = excluded.payload, '
					+ 'expires_at = excluded.expires_at, accessed_at = excluded.accessed_at',
				),
				touch: db.prepare('UPDATE summary_cache SET accessed_at = ? WHERE cache_key = ?'),
				del: db.prepare('DELETE FROM summary_cache WHERE cache_key = ?'),
				deleteExpired: db.prepare('DELETE FROM summary_cache WHERE expires_at <= ?'),
				count: db.prepare('SELECT COUNT(*) AS cnt FROM summary_cache'),
				evictLru: db.prepare(
					'DELETE FROM summary_cache WHERE cache_key IN ('
					+ 'SELECT cache_key FROM summary_cache ORDER BY accessed_at ASC, rowid ASC LIMIT ?'
					+ ')',
				),
			};
			return new SqliteSummaryCache<TEntry>(db, stmts, options, openWarned);
		} catch (e) {
			if (db != null) {
				try {
					db.close();
				} catch {
					// close 失敗は元の初期化エラーを優先して報告する
				}
			}
			const msg = e instanceof Error ? e.message : String(e);
			process.stderr.write(
				`[summaly][sqlite-cache] failed to open "${options.path}" (persistent cache disabled): ${msg}\n`,
			);
			return new SqliteSummaryCache<TEntry>(null, null, options, true);
		}
	}

	get isOperational(): boolean {
		return this.db != null && !this.closed;
	}

	get(cacheKey: string): SqliteCacheHit<TEntry> | null {
		if (this.db == null || this.stmts == null || this.closed) {
			return null;
		}
		const now = this.now();

		const pending = this.pendingWrites.get(cacheKey);
		if (pending !== undefined) {
			if (pending.expiresAt <= now) {
				this.pendingWrites.delete(cacheKey);
				this.pendingDeletes.add(cacheKey);
				this.scheduleFlush();
				return null;
			}
			pending.accessedAt = now;
			return {
				entry: pending.entry,
				remainingTtlMs: pending.expiresAt - now,
			};
		}

		if (this.pendingDeletes.has(cacheKey)) {
			return null;
		}

		try {
			const row = this.stmts.get.get(cacheKey);
			if (row === undefined) {
				return null;
			}
			const kind = row.kind;
			const payload = row.payload;
			const expiresAt = row.expires_at;
			if (typeof kind !== 'string' || typeof payload !== 'string' || typeof expiresAt !== 'number') {
				this.pendingDeletes.add(cacheKey);
				this.scheduleFlush();
				return null;
			}
			if (expiresAt <= now) {
				this.pendingDeletes.add(cacheKey);
				this.scheduleFlush();
				return null;
			}
			const entry = this.decodeEntry(kind, payload);
			if (entry == null) {
				this.pendingDeletes.add(cacheKey);
				this.scheduleFlush();
				return null;
			}
			this.pendingTouches.set(cacheKey, now);
			this.scheduleFlush();
			return {
				entry,
				remainingTtlMs: expiresAt - now,
			};
		} catch (e) {
			this.warnOnce('get failed', e);
			return null;
		}
	}

	set(cacheKey: string, entry: TEntry, ttlMs: number): void {
		if (this.db == null || this.closed) {
			return;
		}
		if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
			this.pendingWrites.delete(cacheKey);
			this.pendingTouches.delete(cacheKey);
			this.pendingDeletes.add(cacheKey);
			this.scheduleFlush();
			return;
		}
		const now = this.now();
		this.pendingDeletes.delete(cacheKey);
		this.pendingTouches.delete(cacheKey);
		this.pendingWrites.set(cacheKey, {
			entry,
			expiresAt: now + ttlMs,
			accessedAt: now,
		});
		if (this.pendingWrites.size >= this.maxPendingBatch) {
			this.flush();
		} else {
			this.scheduleFlush();
		}
	}

	flush(): void {
		if (this.flushTimer != null) {
			clearTimeout(this.flushTimer);
			this.flushTimer = null;
		}
		if (this.db == null || this.stmts == null || this.closed) {
			this.clearPending();
			return;
		}
		if (this.pendingDeletes.size === 0 && this.pendingWrites.size === 0 && this.pendingTouches.size === 0) {
			return;
		}

		const db = this.db;
		const stmts = this.stmts;
		const now = this.now();
		let inTx = false;
		try {
			db.exec('BEGIN IMMEDIATE');
			inTx = true;

			for (const key of this.pendingDeletes) {
				stmts.del.run(key);
			}
			for (const [key, item] of this.pendingWrites) {
				const dbKind = item.entry.kind === 'success' ? 'ok' : 'error';
				const rawPayload = item.entry.kind === 'success' ? item.entry.value : item.entry.error;
				stmts.upsert.run(key, dbKind, JSON.stringify(rawPayload), item.expiresAt, item.accessedAt);
			}
			for (const [key, accessedAt] of this.pendingTouches) {
				stmts.touch.run(accessedAt, key);
			}

			this.writesSincePrune += this.pendingWrites.size;
			const effectivePruneInterval = Math.min(this.pruneInterval, this.maxEntries);
			if (this.writesSincePrune >= effectivePruneInterval) {
				this.writesSincePrune = 0;
				stmts.deleteExpired.run(now);
				const countRow = stmts.count.get();
				const total = countRow !== undefined && typeof countRow.cnt === 'number' ? countRow.cnt : 0;
				if (total > this.maxEntries) {
					stmts.evictLru.run(total - this.maxEntries);
				}
			}

			db.exec('COMMIT');
			inTx = false;
			if (!this.sidecarsCheckedAfterFlush) {
				this.sidecarsCheckedAfterFlush = true;
				restrictDbFilePermissions(this.dbPath, (action, err) => this.warnOnce(action, err));
			}
		} catch (e) {
			if (inTx) {
				try {
					db.exec('ROLLBACK');
				} catch {
					// rollback 失敗は元のエラー報告に譲る
				}
			}
			this.warnOnce('flush failed', e);
		} finally {
			this.clearPending();
		}
	}

	close(): void {
		if (this.closed) {
			return;
		}
		try {
			this.flush();
		} finally {
			this.closed = true;
			if (this.flushTimer != null) {
				clearTimeout(this.flushTimer);
				this.flushTimer = null;
			}
			if (this.db != null) {
				try {
					this.db.close();
				} catch (e) {
					this.warnOnce('close failed', e);
				}
				this.db = null;
				this.stmts = null;
			}
		}
	}

	private decodeEntry(dbKind: string, payload: string): TEntry | null {
		if (dbKind !== 'ok' && dbKind !== 'error') {
			return null;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(payload);
		} catch {
			return null;
		}
		if (!isPlainObject(parsed)) {
			return null;
		}
		if (dbKind === 'ok') {
			return { kind: 'success', value: parsed } as TEntry;
		}
		return { kind: 'error', error: parsed } as TEntry;
	}

	private scheduleFlush(): void {
		if (this.flushTimer != null || this.db == null || this.closed) {
			return;
		}
		this.flushTimer = setTimeout(() => {
			this.flushTimer = null;
			this.flush();
		}, this.flushDelayMs);
		this.flushTimer.unref();
	}

	private clearPending(): void {
		this.pendingWrites.clear();
		this.pendingTouches.clear();
		this.pendingDeletes.clear();
	}

	private warnOnce(action: string, err: unknown): void {
		if (this.warned) {
			return;
		}
		this.warned = true;
		const msg = err instanceof Error ? err.message : String(err);
		process.stderr.write(
			`[summaly][sqlite-cache] ${action} (subsequent errors suppressed): ${msg}\n`,
		);
	}
}
