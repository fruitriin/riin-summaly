import type { DatabaseSync, StatementSync } from 'node:sqlite';

/**
 * Browser Run で描画しても救えなかったホストや、取得エラーの初回時刻・救済済みフラグを
 * 再起動をまたいで覚えておく SQLite テーブル。
 *
 * L2 キャッシュ (`SqliteSummaryCache`) と同じファイルに置くが、`PRAGMA user_version` は L2 キャッシュが
 * スキーマ版の管理に使うので触らない。スキーマを変えるときはテーブル名の版番号を上げる。
 * 書き込みは描画の結果や初回エラーが出たときだけなので、バッチにせず同期で書く。
 */
const TABLE = 'browser_render_negative_v2';
const LEGACY_TABLE = 'browser_render_negative_v1';
const RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const FIRST_ERROR_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SQLITE_BUSY_TIMEOUT_MS = 500;

export interface BrowserRenderNegativeRecord {
	expiresAt: number;
	strikes: number;
	firstErrorAt: number | null;
	rescuedAt: number | null;
}

type Statements = {
	get: StatementSync;
	upsert: StatementSync;
	del: StatementSync;
	prune: StatementSync;
};

function asNullableNumber(v: unknown): number | null {
	return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function migrateLegacyTable(db: DatabaseSync): void {
	const found = db.prepare(
		'SELECT name FROM sqlite_master WHERE type = \'table\' AND name = ?',
	).get(LEGACY_TABLE);
	if (found === undefined) return;

	db.exec('BEGIN IMMEDIATE;');
	try {
		db.exec(
			`INSERT OR IGNORE INTO ${TABLE} (host, expires_at, strikes, updated_at, first_error_at, rescued_at) `
			+ `SELECT host, expires_at, strikes, updated_at, NULL, NULL FROM ${LEGACY_TABLE};`,
		);
		db.exec(`DROP TABLE ${LEGACY_TABLE};`);
		db.exec('COMMIT;');
	} catch (e) {
		try {
			db.exec('ROLLBACK;');
		} catch {
			// ROLLBACK の失敗より移行エラーの報告を優先する
		}
		throw e;
	}
}

export class BrowserRenderNegativeStore {
	private db: DatabaseSync | null;
	private stmts: Statements | null;
	private warned = false;

	private constructor(db: DatabaseSync | null, stmts: Statements | null) {
		this.db = db;
		this.stmts = stmts;
	}

	/** 開けなかったときは何もしないストアを返し、メモリ上のネガティブキャッシュだけで動かす。 */
	static async open(path: string, nowMs = Date.now()): Promise<BrowserRenderNegativeStore> {
		let db: DatabaseSync | null = null;
		try {
			const { DatabaseSync: SqliteDatabaseSync } = await import('node:sqlite');
			db = new SqliteDatabaseSync(path);
			db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};`);
			db.exec(`CREATE TABLE IF NOT EXISTS ${TABLE} (
				host TEXT PRIMARY KEY,
				expires_at INTEGER NOT NULL,
				strikes INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				first_error_at INTEGER,
				rescued_at INTEGER
			);`);
			migrateLegacyTable(db);
			const stmts: Statements = {
				get: db.prepare(`SELECT expires_at, strikes, first_error_at, rescued_at FROM ${TABLE} WHERE host = ?`),
				upsert: db.prepare(
					`INSERT INTO ${TABLE} (host, expires_at, strikes, updated_at, first_error_at, rescued_at) `
					+ 'VALUES (?, ?, ?, ?, ?, ?) '
					+ 'ON CONFLICT(host) DO UPDATE SET expires_at = excluded.expires_at, '
					+ 'strikes = excluded.strikes, updated_at = excluded.updated_at, '
					+ 'first_error_at = excluded.first_error_at, rescued_at = excluded.rescued_at',
				),
				del: db.prepare(`DELETE FROM ${TABLE} WHERE host = ?`),
				prune: db.prepare(
					`DELETE FROM ${TABLE} WHERE updated_at < ? AND expires_at < ? `
					+ 'AND (first_error_at IS NULL OR first_error_at < ?) '
					+ 'AND (rescued_at IS NULL OR rescued_at < ?)',
				),
			};
			stmts.prune.run(nowMs - RETENTION_MS, nowMs, nowMs - FIRST_ERROR_TTL_MS, nowMs - RETENTION_MS);
			return new BrowserRenderNegativeStore(db, stmts);
		} catch (e) {
			if (db != null) {
				try {
					db.close();
				} catch {
					// close の失敗より、開けなかった原因の報告を優先する
				}
			}
			const msg = e instanceof Error ? e.message : String(e);
			process.stderr.write(`[summaly][browser-render] failed to open negative store "${path}" (memory only): ${msg}\n`);
			return new BrowserRenderNegativeStore(null, null);
		}
	}

	get(host: string): BrowserRenderNegativeRecord | null {
		if (this.stmts == null) return null;
		try {
			const row = this.stmts.get.get(host);
			if (row === undefined || typeof row.expires_at !== 'number' || typeof row.strikes !== 'number') return null;
			return {
				expiresAt: row.expires_at,
				strikes: row.strikes,
				firstErrorAt: asNullableNumber(row.first_error_at),
				rescuedAt: asNullableNumber(row.rescued_at),
			};
		} catch (e) {
			this.warnOnce('read failed', e);
			return null;
		}
	}

	put(host: string, record: BrowserRenderNegativeRecord, nowMs = Date.now()): void {
		if (this.stmts == null) return;
		try {
			this.stmts.upsert.run(
				host,
				record.expiresAt,
				record.strikes,
				nowMs,
				record.firstErrorAt,
				record.rescuedAt,
			);
		} catch (e) {
			this.warnOnce('write failed', e);
		}
	}

	delete(host: string): void {
		if (this.stmts == null) return;
		try {
			this.stmts.del.run(host);
		} catch (e) {
			this.warnOnce('delete failed', e);
		}
	}

	close(): void {
		const db = this.db;
		this.db = null;
		this.stmts = null;
		if (db == null) return;
		try {
			db.close();
		} catch {
			// 終了処理中の close 失敗は無視する
		}
	}

	private warnOnce(action: string, err: unknown): void {
		if (this.warned) return;
		this.warned = true;
		const msg = err instanceof Error ? err.message : String(err);
		process.stderr.write(`[summaly][browser-render] negative store ${action} (subsequent errors suppressed): ${msg}\n`);
	}
}
