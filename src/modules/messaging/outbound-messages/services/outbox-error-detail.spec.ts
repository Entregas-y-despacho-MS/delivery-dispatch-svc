import { describe, expect, it } from 'vitest';
import { OUTBOX_LAST_ERROR_MAX_LENGTH, safeErrorDetail } from './outbox-error-detail.js';

describe('safeErrorDetail', () => {
    it('keeps a short one-line error as it is', () => {
        expect(safeErrorDetail('broker down')).toBe('broker down');
    });

    it('keeps only the first line, so a stack trace never reaches the outbox', () => {
        const withStack = 'Publish failed\n    at Publisher.send (/app/dist/publisher.js:10:5)\n    at async run (/app/dist/run.js:3:1)';

        expect(safeErrorDetail(withStack)).toBe('Publish failed');
        expect(safeErrorDetail('Publish failed\r\n    at x')).toBe('Publish failed');
    });

    it('turns control characters, including NUL, into spaces and collapses blanks', () => {
        expect(safeErrorDetail('bad\u0000thing\ttab   spaced')).toBe('bad thing tab spaced');
    });

    it('cuts a long text to the length of the column and marks the cut', () => {
        const long = 'x'.repeat(OUTBOX_LAST_ERROR_MAX_LENGTH + 200);

        const stored = safeErrorDetail(long);

        expect(stored).toHaveLength(OUTBOX_LAST_ERROR_MAX_LENGTH);
        expect(stored.endsWith('…')).toBe(true);
    });

    it('does not cut a text that fits exactly', () => {
        const exact = 'y'.repeat(OUTBOX_LAST_ERROR_MAX_LENGTH);

        expect(safeErrorDetail(exact)).toBe(exact);
    });

    it.each(['', '   ', '\n\nsecond line only'])('answers a generic text when the first line is empty (%j)', (detail) => {
        expect(safeErrorDetail(detail)).toBe('Unknown error.');
    });
});
