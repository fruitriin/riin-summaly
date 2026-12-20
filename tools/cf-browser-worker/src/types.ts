/**
 * Cloudflare Workers ランタイム API と構造互換な最小型定義。
 * `@cloudflare/workers-types` 未インストールの環境でもルート `pnpm typecheck` が動くように分離する。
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

export interface DurableObjectStateLike {
	readonly storage: {
		readonly sql: SqlStorageLike;
	};
}

export interface DurableObjectStubLike {
	fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
}

export interface DurableObjectNamespaceLike {
	idFromName(name: string): unknown;
	get(id: unknown): DurableObjectStubLike;
}

export interface BrowserQuickActionPayload {
	url: string;
	rejectResourceTypes?: string[];
	gotoOptions?: {
		waitUntil?: 'load' | 'domcontentloaded' | 'networkidle0' | 'networkidle2';
		timeout?: number;
	};
}

export interface BrowserBinding {
	quickAction(action: 'content', payload: BrowserQuickActionPayload): Promise<Response>;
}

export interface WorkerExportedHandler<E> {
	fetch(request: Request, env: E): Promise<Response>;
}
