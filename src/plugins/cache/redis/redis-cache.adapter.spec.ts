import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CacheUnavailableException } from '../exceptions/index.js';
import { BREAKER_OPEN_MS, COMMAND_TIMEOUT_MS, RedisCacheAdapter } from './redis-cache.adapter.js';
import type { RedisCacheConfig } from './redis-cache.config.js';

const fakeClient = vi.hoisted(() => ({
    isReady: true,
    isOpen: true,
    on: vi.fn(),
    connect: vi.fn(),
    get: vi.fn(),
    set: vi.fn(),
    del: vi.fn(),
    getDel: vi.fn(),
    eval: vi.fn(),
}));

vi.mock('redis', () => ({ createClient: () => fakeClient }));

const never = (): Promise<never> => new Promise(() => undefined);

describe('RedisCacheAdapter command timeout', () => {
    let cache: RedisCacheAdapter;

    beforeEach(() => {
        vi.useFakeTimers();
        fakeClient.isReady = true;
        for (const fn of [fakeClient.get, fakeClient.set, fakeClient.del, fakeClient.getDel, fakeClient.eval]) fn.mockReset();
        cache = new RedisCacheAdapter({ host: 'localhost', port: 6379 } as RedisCacheConfig);
    });

    afterEach(() => vi.useRealTimers());

    it('answers normally when Redis is quick', async () => {
        fakeClient.get.mockResolvedValue('value');

        await expect(cache.get('k')).resolves.toBe('value');
    });

    it.each([
        ['get', () => { fakeClient.get.mockImplementation(never); return cache.get('k'); }],
        ['set', () => { fakeClient.set.mockImplementation(never); return cache.set('k', 'v'); }],
        ['delete', () => { fakeClient.del.mockImplementation(never); return cache.delete('k'); }],
        ['setWithTtl', () => { fakeClient.set.mockImplementation(never); return cache.setWithTtl('k', 'v', 60); }],
        ['take', () => { fakeClient.getDel.mockImplementation(never); return cache.take('k'); }],
        ['increment', () => { fakeClient.eval.mockImplementation(never); return cache.increment('k', 60); }],
    ])('%s becomes CacheUnavailableException when Redis never answers', async (_name, call) => {
        const outcome = expect(call()).rejects.toBeInstanceOf(CacheUnavailableException);

        await vi.advanceTimersByTimeAsync(COMMAND_TIMEOUT_MS);

        await outcome;
    });

    it('does not time out before the limit', async () => {
        fakeClient.get.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve('late'), COMMAND_TIMEOUT_MS - 100)));
        const outcome = cache.get('k');

        await vi.advanceTimersByTimeAsync(COMMAND_TIMEOUT_MS - 100);

        await expect(outcome).resolves.toBe('late');
    });

    it('turns a Redis error into CacheUnavailableException and leaves no timer behind', async () => {
        fakeClient.get.mockRejectedValue(new Error('boom'));

        await expect(cache.get('k')).rejects.toBeInstanceOf(CacheUnavailableException);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('fails at once, without waiting, when the client is not ready', async () => {
        fakeClient.isReady = false;

        await expect(cache.get('k')).rejects.toBeInstanceOf(CacheUnavailableException);
        expect(fakeClient.get).not.toHaveBeenCalled();
    });
});

describe('RedisCacheAdapter circuit breaker', () => {
    let cache: RedisCacheAdapter;

    beforeEach(() => {
        vi.useFakeTimers();
        fakeClient.isReady = true;
        for (const fn of [fakeClient.get, fakeClient.set, fakeClient.del, fakeClient.getDel, fakeClient.eval]) fn.mockReset();
        cache = new RedisCacheAdapter({ host: 'localhost', port: 6379 } as RedisCacheConfig);
    });

    afterEach(() => vi.useRealTimers());

    /** One command that never answers: waits its timeout and opens the breaker. */
    async function trip(): Promise<void> {
        fakeClient.get.mockImplementationOnce(never);
        const outcome = expect(cache.get('k')).rejects.toBeInstanceOf(CacheUnavailableException);
        await vi.advanceTimersByTimeAsync(COMMAND_TIMEOUT_MS);
        await outcome;
    }

    it('after a timeout, the next commands fail at once without calling Redis, for every kind of command', async () => {
        await trip();
        fakeClient.get.mockClear();

        await expect(cache.get('k')).rejects.toBeInstanceOf(CacheUnavailableException);
        await expect(cache.setWithTtl('k', 'v', 60)).rejects.toBeInstanceOf(CacheUnavailableException);
        await expect(cache.increment('k', 60)).rejects.toBeInstanceOf(CacheUnavailableException);

        expect(fakeClient.get).not.toHaveBeenCalled();
        expect(fakeClient.set).not.toHaveBeenCalled();
        expect(fakeClient.eval).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('a request that issues several commands waits for the first timeout only, not one per command', async () => {
        fakeClient.get.mockImplementation(never);
        fakeClient.set.mockImplementation(never);
        const started = Date.now();

        const first = expect(cache.get('a')).rejects.toBeInstanceOf(CacheUnavailableException);
        await vi.advanceTimersByTimeAsync(COMMAND_TIMEOUT_MS);
        await first;
        await expect(cache.get('b')).rejects.toBeInstanceOf(CacheUnavailableException);
        await expect(cache.setWithTtl('c', 'v', 60)).rejects.toBeInstanceOf(CacheUnavailableException);

        expect(Date.now() - started).toBe(COMMAND_TIMEOUT_MS);
    });

    it('a Redis error that is not a timeout does not open the breaker', async () => {
        fakeClient.get.mockRejectedValueOnce(new Error('boom'));
        await expect(cache.get('k')).rejects.toBeInstanceOf(CacheUnavailableException);

        fakeClient.get.mockResolvedValueOnce('value');

        await expect(cache.get('k')).resolves.toBe('value');
    });

    it('once the open time is over, one command tests Redis, the others still fail at once, and a good answer closes the breaker', async () => {
        await trip();
        await vi.advanceTimersByTimeAsync(BREAKER_OPEN_MS);
        let release!: (value: string) => void;
        fakeClient.get.mockImplementationOnce(() => new Promise<string>((resolve) => { release = resolve; }));

        const probe = cache.get('probe');
        await expect(cache.get('other')).rejects.toBeInstanceOf(CacheUnavailableException);
        release('alive');
        await expect(probe).resolves.toBe('alive');

        fakeClient.get.mockResolvedValueOnce('again');
        await expect(cache.get('k')).resolves.toBe('again');
    });

    it('if the test command times out too, the breaker opens again for the whole time', async () => {
        await trip();
        await vi.advanceTimersByTimeAsync(BREAKER_OPEN_MS);
        fakeClient.get.mockImplementationOnce(never);
        const probe = expect(cache.get('probe')).rejects.toBeInstanceOf(CacheUnavailableException);
        await vi.advanceTimersByTimeAsync(COMMAND_TIMEOUT_MS);
        await probe;
        fakeClient.get.mockClear();

        await expect(cache.get('k')).rejects.toBeInstanceOf(CacheUnavailableException);
        expect(fakeClient.get).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(BREAKER_OPEN_MS);
        fakeClient.get.mockResolvedValueOnce('back');
        await expect(cache.get('k')).resolves.toBe('back');
    });

    it('while it is open, the breaker costs no time: a failing command resolves with no pending timers', async () => {
        await trip();

        await expect(cache.take('k')).rejects.toBeInstanceOf(CacheUnavailableException);

        expect(vi.getTimerCount()).toBe(0);
    });

    describe('writes that invalidate are not skipped by the breaker (review of the PR)', () => {
        it('a delete is attempted while the breaker is open, even if Redis already came back, and answering closes the breaker', async () => {
            await trip();
            fakeClient.del.mockResolvedValueOnce(1);

            await expect(cache.delete('stale')).resolves.toBeUndefined();

            expect(fakeClient.del).toHaveBeenCalledWith('stale');
            fakeClient.get.mockResolvedValueOnce('fresh');
            await expect(cache.get('k')).resolves.toBe('fresh');
        });

        it('setIfNewer with `always` is attempted while the breaker is open; without it, it is skipped like any fill', async () => {
            await trip();
            fakeClient.eval.mockResolvedValue(1);

            await expect(cache.setIfNewer('snapshot', 3, '{}')).rejects.toBeInstanceOf(CacheUnavailableException);
            expect(fakeClient.eval).not.toHaveBeenCalled();

            await expect(cache.setIfNewer('snapshot', 3, '{}', { always: true })).resolves.toBeUndefined();
            expect(fakeClient.eval).toHaveBeenCalledTimes(1);
        });

        it('what is not an invalidation stays skipped: reads, fills and counters', async () => {
            await trip();
            fakeClient.get.mockClear();
            fakeClient.eval.mockResolvedValue(1);

            await expect(cache.get('k')).rejects.toBeInstanceOf(CacheUnavailableException);
            await expect(cache.setWithTtl('k', 'v', 60)).rejects.toBeInstanceOf(CacheUnavailableException);
            await expect(cache.increment('k', 60)).rejects.toBeInstanceOf(CacheUnavailableException);

            expect(fakeClient.get).not.toHaveBeenCalled();
            expect(fakeClient.set).not.toHaveBeenCalled();
            expect(fakeClient.eval).not.toHaveBeenCalled();
        });

        it('a delete that times out while the breaker is open waits its limit once and keeps the breaker open', async () => {
            await trip();
            fakeClient.del.mockImplementationOnce(never);
            const started = Date.now();

            const outcome = expect(cache.delete('stale')).rejects.toBeInstanceOf(CacheUnavailableException);
            await vi.advanceTimersByTimeAsync(COMMAND_TIMEOUT_MS);
            await outcome;
            fakeClient.get.mockClear();

            expect(Date.now() - started).toBe(COMMAND_TIMEOUT_MS);
            await expect(cache.get('k')).rejects.toBeInstanceOf(CacheUnavailableException);
            expect(fakeClient.get).not.toHaveBeenCalled();
        });

        it('a delete does not use up the single test command of a half open breaker', async () => {
            await trip();
            await vi.advanceTimersByTimeAsync(BREAKER_OPEN_MS);
            let release!: (value: string) => void;
            fakeClient.get.mockImplementationOnce(() => new Promise<string>((resolve) => { release = resolve; }));
            fakeClient.del.mockResolvedValueOnce(1);

            const probe = cache.get('probe');
            await expect(cache.delete('stale')).resolves.toBeUndefined();
            release('alive');

            await expect(probe).resolves.toBe('alive');
        });
    });
});
