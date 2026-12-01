import { describe, expect, it } from 'vitest';
import { getCorsOptions, isOriginAllowed } from './cors.js';

describe('getCorsOptions', () => {
    it.each(['*', 'https://web.example.com,https://admin.example.com'])('exposes X-Request-Id to browsers (%s)', (origins) => {
        expect(getCorsOptions(origins).exposedHeaders).toEqual(['X-Request-Id']);
    });
});

describe('isOriginAllowed', () => {
    const list = 'https://web.example.com, https://admin.example.com';

    it.each([
        ['https://web.example.com', list, true],
        ['https://admin.example.com', list, true],
        ['https://evil.example.com', list, false],
        ['https://evil.example.com', '*', true],
        [undefined, list, true],
    ])('%s against "%s" -> %s', (origin, allowed, expected) => {
        expect(isOriginAllowed(origin, allowed)).toBe(expected);
    });

    it('rejects an origin without raising an error', () => {
        const origin = getCorsOptions(list).origin as (o: string, cb: (e: Error | null, allow?: boolean) => void) => void;
        let answer: unknown;
        origin('https://evil.example.com', (error, allow) => { answer = [error, allow]; });
        expect(answer).toEqual([null, false]);
    });
});
