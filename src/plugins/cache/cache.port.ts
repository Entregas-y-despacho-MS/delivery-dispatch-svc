/** Options of a write that must not be lost. */
export interface CacheWriteOptions {
    /**
     * Try the command even while the adapter treats the cache as unavailable (the Redis circuit breaker is open). Use it for a write that
     * invalidates or replaces what other readers will trust, where skipping it would leave a stale value behind without any error.
     * Never for a fill: a fill that is skipped only costs a later miss.
     */
    always?: boolean;
}

export abstract class CacheService {
    abstract get(key: string): Promise<string | null>;
    abstract set(key: string, value: string): Promise<void>;
    abstract setIfNewer(key: string, version: number, value: string, options?: CacheWriteOptions): Promise<void>;
    /** Removes a key. An invalidation is always attempted by the Redis adapter, even with its circuit breaker open (see `CacheWriteOptions.always`). */
    abstract delete(key: string): Promise<void>;

    /** Stores a value that disappears on its own after `ttlSeconds` (codes, proofs: the expiry is the cache's job). */
    abstract setWithTtl(key: string, value: string, ttlSeconds: number): Promise<void>;

    /**
     * Stores a value that disappears after `ttlSeconds` ONLY IF the key is empty, in one atomic step (Redis `SET NX EX`).
     * True when it was stored, false when something was already there; it never overwrites. Use it to put something back
     * without trampling what someone else stored in the meantime: a read followed by a write is not safe.
     */
    abstract setIfAbsent(key: string, value: string, ttlSeconds: number): Promise<boolean>;

    /**
     * Adds 1 to a counter and returns the new value, atomically: two callers never get the same number.
     * The counter lives `ttlSeconds` from its FIRST increment (a fixed window); later increments do not extend it.
     */
    abstract increment(key: string, ttlSeconds: number): Promise<number>;

    /** Reads and removes a value in one step: of two concurrent callers only one receives it. */
    abstract take(key: string): Promise<string | null>;
}
