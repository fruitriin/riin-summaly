/**
 * hedge 負の学習: 「全経路失敗した host」を短 TTL で記憶する in-memory 抑制キャッシュ (phase20.3)。
 *
 * 本番 256h の実測で hedge fire の 79% が全経路失敗 (= 1 リクエストで最大 4 経路の無駄弾) だった。
 * 全経路失敗した host は TTL の間 challenger fan-out を抑制し、champion 1 経路のみ発火させる。
 *
 * 設計:
 * - **champion は抑制中も常に発火する** (サイト復活の検知経路。最悪ケースでも phase18 以前の
 *   単発リクエストと同じ挙動で、正しさは劣化しない)
 * - champion 成功でエントリ即削除 = 復活の自動検知
 * - 抑制中の champion 失敗では TTL を**延長しない** (sliding にすると「後から proxy だけ通る」ような
 *   復活を hedge で再発見できなくなる。TTL 失効ごとに 1 burst だけ hedge を許す)
 * - in-memory only。再起動でリセットされても初回 1 burst で再学習される
 * - LRU 風 evict (Map の挿入順を利用、上限超過で最古を削除) でメモリを有界に保つ
 */

/** 抑制 TTL のデフォルト (1 時間)。`[scraping.fallback].hedgeSuppressTtlMs` で変更可能 */
export const DEFAULT_HEDGE_SUPPRESS_TTL_MS = 60 * 60 * 1000;

const DEFAULT_MAX_ENTRIES = 1000;

type SuppressEntry = {
	suppressedUntil: number;
	/** 全経路の失敗が 429 だったか (観測用。TTL には影響させない — phase20.3 Step 2 の判断) */
	all429: boolean;
};

export class HedgeSuppressCache {
	private readonly map = new Map<string, SuppressEntry>();
	private readonly maxEntries: number;

	constructor(maxEntries: number = DEFAULT_MAX_ENTRIES) {
		this.maxEntries = maxEntries;
	}

	/** 抑制中なら true。TTL 失効エントリはこの参照時に掃除される */
	isSuppressed(host: string, now: number = Date.now()): boolean {
		const e = this.map.get(host);
		if (e == null) return false;
		if (now >= e.suppressedUntil) {
			this.map.delete(host);
			return false;
		}
		return true;
	}

	/** 全経路失敗を記録して抑制を開始する。既存エントリは delete → set で挿入順を最新化 (LRU) */
	register(host: string, ttlMs: number, all429: boolean, now: number = Date.now()): void {
		if (Number.isNaN(ttlMs) || ttlMs <= 0) {
			this.map.delete(host);
			return;
		}
		this.map.delete(host);
		this.map.set(host, { suppressedUntil: now + ttlMs, all429 });
		while (this.map.size > this.maxEntries) {
			const oldest = this.map.keys().next().value;
			if (oldest == null) break;
			this.map.delete(oldest);
		}
	}

	/** champion 成功時の即解除 (サイト復活の自動検知) */
	clear(host: string): void {
		this.map.delete(host);
	}

	get size(): number {
		return this.map.size;
	}
}

let activeCache = new HedgeSuppressCache();

export function getHedgeSuppressCache(): HedgeSuppressCache {
	return activeCache;
}

/** テスト用: 抑制キャッシュを空の新規インスタンスに差し替える */
export function resetHedgeSuppressCache(): void {
	activeCache = new HedgeSuppressCache();
}
