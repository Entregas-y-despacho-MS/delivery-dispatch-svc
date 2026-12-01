import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { createClient, RedisClientType } from 'redis';
import { CacheService, type CacheWriteOptions } from '../cache.port.js';
import { CacheUnavailableException } from '../exceptions/index.js';
import { RedisCacheConfig } from './redis-cache.config.js';

/** Longest a single Redis command may take before the cache is treated as unavailable. */
export const COMMAND_TIMEOUT_MS = 2000;

/**
 * After a command times out, the cache is treated as unavailable for this long without calling Redis at all. Without it every
 * command of every request waits its full `COMMAND_TIMEOUT_MS` while Redis does not answer, and a request that reads a few
 * settings and a cached report waits 2 s for each one (measured with a paused Redis: 8 s for `GET /reports/sla`).
 */
export const BREAKER_OPEN_MS = 10_000;

@Injectable()
export class RedisCacheAdapter extends CacheService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(RedisCacheAdapter.name);
    private readonly client: RedisClientType;
    /** Until this instant (ms epoch) the breaker is open: commands fail at once. 0 = closed. */
    private openUntil = 0;
    /** The breaker is half open and one command is already testing Redis: the rest keep failing at once. */
    private probing = false;

    constructor(config: RedisCacheConfig) {
        super();
        this.client = createClient({
            socket: {
                host: config.host,
                port: config.port,
                connectTimeout: 1500,
                reconnectStrategy: (retries) => Math.min(250 * 2 ** Math.min(retries, 4), 4000),
                ...(config.tls && { tls: true }),
            },
            ...(config.password && { password: config.password }),
        });
        this.client.on('error', () => this.logger.warn('Redis is unavailable; settings will use PostgreSQL.'));
    }

    onModuleInit(): void {
        void this.client.connect().catch(() => this.logger.warn('Redis is unavailable; settings will use PostgreSQL.'));
    }

    async onModuleDestroy(): Promise<void> {
        if (!this.client.isOpen) return;
        if (!this.client.isReady) {
            this.client.destroy();
            return;
        }
        await this.client.quit().catch(() => this.client.destroy());
    }

    async get(key: string): Promise<string | null> {
        return await this.guard(async () => await this.client.get(key));
    }

    async set(key: string, value: string): Promise<void> {
        await this.guard(async () => {
            await this.client.set(key, value);
        });
    }

    async setIfNewer(key: string, version: number, value: string, options: CacheWriteOptions = {}): Promise<void> {
        await this.guard(async () => {
            await this.client.eval(
                'local v=redis.call("GET",KEYS[1]); if v then local ok,d=pcall(cjson.decode,v); if ok and tonumber(d.version) and tonumber(d.version)>tonumber(ARGV[1]) then return 0 end end; redis.call("SET",KEYS[1],ARGV[2]); return 1',
                { keys: [key], arguments: [String(version), value] },
            );
        }, options.always === true);
    }

    async delete(key: string): Promise<void> {
        // An invalidation: skipping it would leave the old value in Redis, without any error, until its TTL. Always attempted.
        await this.guard(async () => {
            await this.client.del(key);
        }, true);
    }

    async setWithTtl(key: string, value: string, ttlSeconds: number): Promise<void> {
        await this.guard(async () => {
            await this.client.set(key, value, { EX: Math.max(1, Math.ceil(ttlSeconds)) });
        });
    }

    async setIfAbsent(key: string, value: string, ttlSeconds: number): Promise<boolean> {
        // SET NX EX is one command: it answers 'OK' when it stored the value and null when the key already existed.
        return await this.guard(async () => (await this.client.set(key, value, { NX: true, EX: Math.max(1, Math.ceil(ttlSeconds)) })) === 'OK');
    }

    async increment(key: string, ttlSeconds: number): Promise<number> {
        // One script, so a crash between INCR and EXPIRE can never leave a counter that never expires.
        return await this.guard(async () => Number(await this.client.eval(
            'local n=redis.call("INCR",KEYS[1]); if n==1 then redis.call("EXPIRE",KEYS[1],ARGV[1]) end; return n',
            { keys: [key], arguments: [String(Math.max(1, Math.ceil(ttlSeconds)))] },
        )));
    }

    async take(key: string): Promise<string | null> {
        return await this.guard(async () => await this.client.getDel(key));
    }

    /**
     * Every command is bounded by `COMMAND_TIMEOUT_MS`. A Redis that is connected but not answering (paused, saturated,
     * a half-open socket) would otherwise leave the request waiting; here it counts as unavailable, so callers fall back to
     * PostgreSQL. The abandoned command is not cancelled: the client still resolves or rejects it later and that is ignored.
     * Caveat: when a timed-out command is a consuming one (`take`, `increment`, `setIfAbsent`), the caller saw a failure but
     * Redis may still apply it later (the code or the attempt is spent). Callers treat that as "ask for a new one".
     *
     * Circuit breaker: a TIMEOUT opens it for `BREAKER_OPEN_MS`, during which every command fails at once with the same
     * exception (so the fallback to PostgreSQL costs nothing instead of 2 s per command). When that time is over, ONE command
     * is let through to test Redis (the others still fail at once until it answers): if it answers the breaker closes, if it
     * times out again it reopens. A Redis error that is not a timeout does not open it: the client reconnects by itself and
     * `isReady` already makes the commands fail at once while it is down.
     *
     * What the breaker skips is only what costs a miss: reads, fills, counters and the like. A write that invalidates or replaces
     * what other readers trust (`delete`, and `setIfNewer` with `always`) passes `bypassBreaker`: it is attempted even while the
     * breaker is open, because skipping it would leave a stale value in Redis with no error to show for it, even if Redis is
     * already back. If it answers, the breaker closes (Redis is alive); if it times out, the breaker opens again.
     */
    private async guard<T>(operation: () => Promise<T>, bypassBreaker = false): Promise<T> {
        if (!this.client.isReady) throw new CacheUnavailableException();
        const isProbe = bypassBreaker ? false : this.admit();
        let timer: NodeJS.Timeout | undefined;
        let timedOut = false;
        try {
            const pending = operation();
            pending.catch(() => undefined);
            const result = await Promise.race([
                pending,
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => {
                        timedOut = true;
                        reject(new CacheUnavailableException());
                    }, COMMAND_TIMEOUT_MS);
                }),
            ]);
            this.openUntil = 0;
            return result;
        } catch {
            if (timedOut) this.openUntil = Date.now() + BREAKER_OPEN_MS;
            throw new CacheUnavailableException();
        } finally {
            clearTimeout(timer);
            if (isProbe) this.probing = false;
        }
    }

    /** Lets a command through or throws. Returns true when the command is the one testing Redis after the breaker was open. */
    private admit(): boolean {
        if (this.openUntil === 0) return false;
        if (Date.now() < this.openUntil || this.probing) throw new CacheUnavailableException();
        this.probing = true;
        return true;
    }
}
