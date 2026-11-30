import { describe, expect, it } from 'vitest';
import { coveragePct, isValidRange, trendDays } from './coverage-report.js';

// 2026-11-30 is a Monday.
const calendar = { workingWeekdays: new Set([1, 2, 3, 4, 5]), nonWorkingDates: new Set(['2026-12-02']) };

describe('coverage report', () => {
    it('is N/D with nothing to cover, and 0 when nothing of it was covered', () => {
        expect(coveragePct(0, 0)).toBeNull();
        expect(coveragePct(0, 4)).toBe(0);
        expect(coveragePct(2, 3)).toBe(66.67);
    });

    it('accepts up to 366 days in order', () => {
        expect(isValidRange('2026-01-01', '2027-01-01')).toBe(true);
        expect(isValidRange('2026-01-01', '2027-01-02')).toBe(false);
        expect(isValidRange('2026-01-02', '2026-01-01')).toBe(false);
    });

    it('lists the operating days up to the last one, plus any day that has a cutoff', () => {
        expect(trendDays('2026-11-28', '2026-12-08', '2026-12-03', calendar, new Set(['2026-11-29', '2026-12-07'])))
            .toEqual(['2026-11-29', '2026-11-30', '2026-12-01', '2026-12-03', '2026-12-07']);
    });

    it('knows only the taken days without a calendar', () => {
        expect(trendDays('2026-11-30', '2026-12-04', '2026-12-04', null, new Set(['2026-12-01']))).toEqual(['2026-12-01']);
    });
});
