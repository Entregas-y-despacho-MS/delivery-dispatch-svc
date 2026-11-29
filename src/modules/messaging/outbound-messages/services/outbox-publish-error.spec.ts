import { describe, expect, it } from 'vitest';
import { isPermanentPublishError } from './outbox-publish-error.js';

/** The error the client library of Pub/Sub rejects with: an `Error` that carries the gRPC status in `code`. */
const grpcError = (code: unknown, message = 'broker error') => Object.assign(new Error(message), { code });

describe('isPermanentPublishError', () => {
    it.each([
        [3, 'INVALID_ARGUMENT'],
        [5, 'NOT_FOUND'],
        [7, 'PERMISSION_DENIED'],
        [9, 'FAILED_PRECONDITION'],
        [12, 'UNIMPLEMENTED'],
        [16, 'UNAUTHENTICATED'],
    ])('treats the gRPC status %i (%s) as permanent', (code) => {
        expect(isPermanentPublishError(grpcError(code))).toBe(true);
    });

    it.each([
        [1, 'CANCELLED'],
        [2, 'UNKNOWN'],
        [4, 'DEADLINE_EXCEEDED'],
        [6, 'ALREADY_EXISTS'],
        [8, 'RESOURCE_EXHAUSTED'],
        [10, 'ABORTED'],
        [13, 'INTERNAL'],
        [14, 'UNAVAILABLE'],
    ])('keeps retrying the gRPC status %i (%s)', (code) => {
        expect(isPermanentPublishError(grpcError(code))).toBe(false);
    });

    it('keeps retrying an error without a code: a network failure, a timeout, a plain message', () => {
        expect(isPermanentPublishError(new Error('broker down'))).toBe(false);
        expect(isPermanentPublishError(new Error('Publish timed out after 2000 ms.'))).toBe(false);
        expect(isPermanentPublishError('connection reset')).toBe(false);
        expect(isPermanentPublishError(undefined)).toBe(false);
        expect(isPermanentPublishError(null)).toBe(false);
    });

    it('only trusts a numeric code: a string such as the one of a Node network error is not a gRPC status', () => {
        expect(isPermanentPublishError(grpcError('5'))).toBe(false);
        expect(isPermanentPublishError(grpcError('ECONNRESET'))).toBe(false);
        expect(isPermanentPublishError(grpcError(5.5))).toBe(false);
        expect(isPermanentPublishError(grpcError(Number.NaN))).toBe(false);
    });

    it('also reads the code of the cause, where a wrapper of the client library puts it', () => {
        expect(isPermanentPublishError(Object.assign(new Error('wrapped'), { cause: grpcError(5) }))).toBe(true);
        expect(isPermanentPublishError(Object.assign(new Error('wrapped'), { cause: grpcError(14) }))).toBe(false);
        expect(isPermanentPublishError(Object.assign(new Error('wrapped'), { cause: 'not an object' }))).toBe(false);
    });
});
