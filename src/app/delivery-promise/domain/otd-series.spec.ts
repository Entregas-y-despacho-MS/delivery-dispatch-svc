import { describe, expect, it } from 'vitest';
import { OtdGranularity, groupRate, mondayOf, periodStarts, sumGroups } from './otd-series.js';

const group = (overrides = {}) => ({ onTime: 0, late: 0, openOverdue: 0, closedUndelivered: 0, excludedByCancellation: 0, ...overrides });

describe('groupRate', () => {
    it('is the on-time ones over every class of the group, open overdue included', () => {
        expect(groupRate(group({ onTime: 3, late: 1, openOverdue: 1 }), 0)).toMatchObject({ denominator: 5, percentage: 60, nd: null });
    });

    it('is N/D with no valid cohort when the group has nothing to measure, never 0', () => {
        expect(groupRate(group({ excludedByCancellation: 2 }), 0)).toMatchObject({ denominator: 0, percentage: null, nd: 'no_valid_cohort', excludedCancellations: 2 });
    });

    it('is N/D in every group when the range has deliveries with no history, with the figures still shown', () => {
        expect(groupRate(group({ onTime: 3, late: 1 }), 2)).toMatchObject({ onTime: 3, denominator: 4, percentage: null, nd: 'history_coverage_incomplete' });
    });
});

describe('sumGroups', () => {
    it('adds the groups class by class', () => {
        expect(sumGroups([group({ onTime: 2, late: 1 }), group({ onTime: 1, openOverdue: 4, excludedByCancellation: 1 })])).toEqual(
            group({ onTime: 3, late: 1, openOverdue: 4, excludedByCancellation: 1 }),
        );
    });
});

describe('mondayOf', () => {
    it('names the week by its Monday', () => {
        expect(mondayOf('2026-11-09')).toBe('2026-11-09'); // Monday
        expect(mondayOf('2026-11-15')).toBe('2026-11-09'); // Sunday
        expect(mondayOf('2026-11-16')).toBe('2026-11-16');
        expect(mondayOf('2026-03-01')).toBe('2026-02-23'); // across a month
    });
});

describe('periodStarts', () => {
    const NOW = new Date('2026-11-12T15:00:00Z'); // Thursday the 12th in Bolivia

    it('lists every day of the range, including the ones with nothing to measure', () => {
        expect(periodStarts('2026-11-09', '2026-11-11', OtdGranularity.DAY, NOW)).toEqual(['2026-11-09', '2026-11-10', '2026-11-11']);
    });

    it('stops at today in Bolivia: a promise of a later day has not expired', () => {
        expect(periodStarts('2026-11-10', '2026-11-30', OtdGranularity.DAY, NOW)).toEqual(['2026-11-10', '2026-11-11', '2026-11-12']);
    });

    it('uses the Bolivia day, not the UTC one: 02:00Z of the 13th is still the 12th there', () => {
        expect(periodStarts('2026-11-12', '2026-11-30', OtdGranularity.DAY, new Date('2026-11-13T02:00:00Z'))).toEqual(['2026-11-12']);
    });

    it('lists the weeks from the Monday of the first one', () => {
        expect(periodStarts('2026-11-04', '2026-11-30', OtdGranularity.WEEK, NOW)).toEqual(['2026-11-02', '2026-11-09']);
    });

    it('is empty when the whole range is in the future', () => {
        expect(periodStarts('2026-12-01', '2026-12-31', OtdGranularity.DAY, NOW)).toEqual([]);
    });
});
