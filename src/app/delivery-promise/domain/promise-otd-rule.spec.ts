import { describe, expect, it } from 'vitest';
import { buildPromiseOtdReport } from './otd-metrics.js';
import {
    OtdNdReason,
    PROMISE_OTD_RULE_VERSION,
    PromiseOutcome,
    classifyPromiseOutcome,
    emptyPromiseOtdCounts,
    promiseRate,
    promiseShift,
    type MeasuredPromise,
    type PromiseOtdCounts,
} from './promise-otd-rule.js';

// Window 09:00–11:00 in Bolivia (UTC-4) = 13:00–15:00Z.
const WINDOW_START = new Date('2026-11-10T13:00:00Z');
const WINDOW_END = new Date('2026-11-10T15:00:00Z');

const promise = (overrides: Partial<MeasuredPromise> = {}): MeasuredPromise => ({
    status: 'delivered',
    closedAt: new Date('2026-11-10T14:00:00Z'),
    windowStart: WINDOW_START,
    windowEnd: WINDOW_END,
    ...overrides,
});

const counts = (overrides: Partial<PromiseOtdCounts> = {}): PromiseOtdCounts => ({ ...emptyPromiseOtdCounts(), ...overrides });

describe('classifyPromiseOutcome', () => {
    it('is on time when delivered inside the window, both ends included', () => {
        expect(classifyPromiseOutcome(promise())).toBe(PromiseOutcome.ON_TIME);
        expect(classifyPromiseOutcome(promise({ closedAt: WINDOW_START }))).toBe(PromiseOutcome.ON_TIME);
        expect(classifyPromiseOutcome(promise({ closedAt: WINDOW_END }))).toBe(PromiseOutcome.ON_TIME);
    });

    it('is late when delivered one second after the window or before it starts', () => {
        expect(classifyPromiseOutcome(promise({ closedAt: new Date('2026-11-10T15:00:01Z') }))).toBe(PromiseOutcome.LATE);
        expect(classifyPromiseOutcome(promise({ closedAt: new Date('2026-11-10T12:59:59Z') }))).toBe(PromiseOutcome.LATE);
    });

    it('never calls a delivered dispatch without closing time on time', () => {
        expect(classifyPromiseOutcome(promise({ closedAt: null }))).toBe(PromiseOutcome.LATE);
    });

    it('keeps a dispatch that is still open as open overdue, rescheduled ones included', () => {
        for (const status of ['pending', 'scheduled', 'assigned', 'out_for_delivery', 'incident', 'rescheduled']) {
            expect(classifyPromiseOutcome(promise({ status, closedAt: null }))).toBe(PromiseOutcome.OPEN_OVERDUE);
        }
    });

    it('keeps a dispatch finished without delivery apart from the late ones', () => {
        for (const status of ['not_delivered', 'returned', 'returned_to_warehouse', 'cancelled']) {
            expect(classifyPromiseOutcome(promise({ status }))).toBe(PromiseOutcome.CLOSED_UNDELIVERED);
        }
    });
});

describe('promiseShift', () => {
    it('derives the shift from the local hour of the window start, not the UTC one', () => {
        expect(promiseShift(new Date('2026-11-10T13:00:00Z'))).toBe('morning'); // 09:00 Bolivia
        expect(promiseShift(new Date('2026-11-10T15:59:00Z'))).toBe('morning'); // 11:59 Bolivia
        expect(promiseShift(new Date('2026-11-10T16:00:00Z'))).toBe('afternoon'); // 12:00 Bolivia
        expect(promiseShift(new Date('2026-11-10T18:00:00Z'))).toBe('afternoon'); // 14:00 Bolivia
    });

    it('does not read the UTC hour: 02:00Z is 22:00 of the previous day in Bolivia', () => {
        expect(promiseShift(new Date('2026-11-11T02:00:00Z'))).toBe('afternoon'); // UTC would say morning
    });

    it('has no shift without a window', () => {
        expect(promiseShift(null)).toBe('unknown');
    });
});

describe('promiseRate', () => {
    it('divides the on-time ones by every class of the cohort, open overdue included', () => {
        const rate = promiseRate(counts({ onTime: 6, late: 1, openOverdue: 2, closedUndelivered: 1 }));
        expect(rate).toEqual({ numerator: 6, denominator: 10, percentage: 60, nd: null });
    });

    it('is N/D with cause no_valid_cohort, never 0, when nothing is left to measure', () => {
        expect(promiseRate(counts())).toEqual({ numerator: 0, denominator: 0, percentage: null, nd: OtdNdReason.NO_VALID_COHORT });
        expect(promiseRate(counts({ excludedByCancellation: 4 })).percentage).toBeNull();
    });

    it('is 0 only when there is a cohort and none is on time', () => {
        expect(promiseRate(counts({ late: 3 })).percentage).toBe(0);
    });

    it('is N/D when deliveries of the range have no history, even with a cohort', () => {
        const rate = promiseRate(counts({ onTime: 5, late: 1, unmeasurable: 2 }));
        expect(rate).toMatchObject({ numerator: 5, denominator: 6, percentage: null, nd: OtdNdReason.HISTORY_COVERAGE_INCOMPLETE });
    });

    it('blames the missing history, not the empty cohort, when both apply', () => {
        expect(promiseRate(counts({ unmeasurable: 1 })).nd).toBe(OtdNdReason.HISTORY_COVERAGE_INCOMPLETE);
    });

    it('shows 100 only when none is out of the window', () => {
        expect(promiseRate(counts({ onTime: 1_999, late: 1 })).percentage).toBe(99.9);
        expect(promiseRate(counts({ onTime: 2_000 })).percentage).toBe(100);
    });
});

describe('buildPromiseOtdReport', () => {
    const now = new Date('2026-11-20T12:00:00Z');
    const query = { from: '2026-11-01', to: '2026-11-15' };

    it('carries the rule version, the as-of mark, the classes and the counts of the history', () => {
        const report = buildPromiseOtdReport(query, counts({ onTime: 6, late: 1, openOverdue: 2, closedUndelivered: 1, replacedAfterExpiry: 3, reconstructed: 4, excludedByCancellation: 2 }), now);
        expect(report).toMatchObject({
            ruleVersion: PROMISE_OTD_RULE_VERSION,
            basis: 'promise',
            dateBasis: 'promise_window_end',
            asOf: '2026-11-20T12:00:00.000Z',
            nd: null,
            promise: { breakdown: { onTime: 6, late: 1, openOverdue: 2, closedUndelivered: 1 }, replacedAfterExpiryCount: 3, reconstructedCount: 4, unmeasurableCount: 0 },
            metrics: { numerator: 6, denominator: 10, n: 10, percentage: 60, notOnTimeCount: 4, excludedCancellations: { count: 2, reason: 'cancelled_before_promise_expired' } },
            empty: false,
        });
    });

    it('says why the rate is N/D and leaves the percentage null', () => {
        const report = buildPromiseOtdReport(query, counts({ onTime: 3, unmeasurable: 2 }), now);
        expect(report.nd).toEqual({ reason: 'history_coverage_incomplete' });
        expect(report.metrics.percentage).toBeNull();
        expect(report.empty).toBe(false);
    });

    it('is empty only when there is nothing to measure, exclude or flag', () => {
        expect(buildPromiseOtdReport(query, counts(), now)).toMatchObject({ empty: true, nd: { reason: 'no_valid_cohort' } });
        expect(buildPromiseOtdReport(query, counts({ excludedByCancellation: 1 }), now).empty).toBe(false);
    });
});
