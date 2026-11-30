import { describe, expect, it } from 'vitest';
import {
    buildRmaReceiptMetrics,
    classifyRmaCycle,
    daysBetween,
    median,
    RmaCycleCategory as C,
    unresolvedAgeDays,
    type RmaCaseSample,
    type RmaCycleFacts,
} from './rma-cycle.js';

const APPROVED = new Date('2026-11-10T12:00:00Z');
const NOW = new Date('2026-11-30T12:00:00Z');
const days = (n: number) => new Date(APPROVED.getTime() + n * 86_400_000);

const facts = (overrides: Partial<RmaCycleFacts> = {}): RmaCycleFacts => ({
    pickupStatus: 'scheduled', approvedAt: APPROVED, receivedAt: null, cancelledAt: null, crmCaseId: 'CRM-1', ...overrides,
});

const sample = (category: C, daysValue: number | null, hasCrmCase = true): RmaCaseSample => ({ category, days: daysValue, hasCrmCase });

describe('median', () => {
    it('odd count: the middle one', () => expect(median([5, 1, 3])).toBe(3));
    it('even count: the mean of the two middle ones', () => expect(median([4, 1, 2, 10])).toBe(3));
    it('one value is itself', () => expect(median([7.5])).toBe(7.5));
    it('no values is null, never 0', () => expect(median([])).toBeNull());
    it('does not mutate its input', () => {
        const input = [3, 1, 2];
        median(input);
        expect(input).toEqual([3, 1, 2]);
    });
});

describe('classifyRmaCycle', () => {
    it('received after approval is received; same instant is zero days, still received', () => {
        expect(classifyRmaCycle(facts({ receivedAt: days(4) }))).toBe(C.RECEIVED);
        expect(classifyRmaCycle(facts({ receivedAt: APPROVED }))).toBe(C.RECEIVED);
    });

    it('received without approval has no clock', () => {
        expect(classifyRmaCycle(facts({ approvedAt: null, receivedAt: days(1) }))).toBe(C.RECEIVED_WITHOUT_APPROVAL);
    });

    it('received before the approval is inconsistent', () => {
        expect(classifyRmaCycle(facts({ receivedAt: new Date(APPROVED.getTime() - 1) }))).toBe(C.INCONSISTENT_DATES);
    });

    it('a receipt wins over a later cancellation', () => {
        expect(classifyRmaCycle(facts({ receivedAt: days(2), cancelledAt: days(3) }))).toBe(C.RECEIVED);
    });

    it('not received: cancelled, failed or open', () => {
        expect(classifyRmaCycle(facts({ cancelledAt: days(1) }))).toBe(C.CANCELLED);
        expect(classifyRmaCycle(facts({ pickupStatus: 'incident' }))).toBe(C.FAILED);
        expect(classifyRmaCycle(facts({ pickupStatus: 'not_delivered' }))).toBe(C.FAILED);
        expect(classifyRmaCycle(facts({ pickupStatus: 'picked_up_in_transit' }))).toBe(C.OPEN);
        expect(classifyRmaCycle(facts({ pickupStatus: null }))).toBe(C.OPEN);
    });
});

describe('days and ages', () => {
    it('days between keeps the fraction', () => expect(daysBetween(APPROVED, days(1.5))).toBe(1.5));

    it('an open case ages up to the cut; a cancelled one up to its cancellation', () => {
        expect(unresolvedAgeDays(facts(), C.OPEN, NOW)).toBe(20);
        expect(unresolvedAgeDays(facts({ cancelledAt: days(3) }), C.CANCELLED, NOW)).toBe(3);
    });

    it('a cancelled pickup without a cancellation moment is cancelled with an N/D age', () => {
        const cancelled = facts({ pickupStatus: 'cancelled' });
        expect(classifyRmaCycle(cancelled)).toBe(C.CANCELLED);
        expect(unresolvedAgeDays(cancelled, C.CANCELLED, NOW)).toBeNull();
    });

    it('is N/D without approval and never negative', () => {
        expect(unresolvedAgeDays(facts({ approvedAt: null }), C.OPEN, NOW)).toBeNull();
        expect(unresolvedAgeDays(facts(), C.OPEN, new Date(APPROVED.getTime() - 86_400_000))).toBe(0);
    });
});

describe('buildRmaReceiptMetrics', () => {
    it('median of an odd number of received cases', () => {
        const metrics = buildRmaReceiptMetrics([sample(C.RECEIVED, 2), sample(C.RECEIVED, 9), sample(C.RECEIVED, 4)]);
        expect(metrics).toMatchObject({ medianDays: 4, n: 3, receivedCount: 3, unavailableReason: null });
    });

    it('median of an even number of received cases is the mean of the two middle ones', () => {
        const metrics = buildRmaReceiptMetrics([sample(C.RECEIVED, 2), sample(C.RECEIVED, 4), sample(C.RECEIVED, 6), sample(C.RECEIVED, 20)]);
        expect(metrics.medianDays).toBe(5);
    });

    it('open, failed and cancelled never enter the median but are always reported with quantity and age', () => {
        const metrics = buildRmaReceiptMetrics([
            sample(C.RECEIVED, 3),
            sample(C.OPEN, 20), sample(C.OPEN, 4), sample(C.OPEN, null),
            sample(C.FAILED, 8),
            sample(C.CANCELLED, 2),
        ]);
        expect(metrics.medianDays).toBe(3);
        expect(metrics.open).toEqual({ count: 3, measuredCount: 2, medianAgeDays: 12, oldestAgeDays: 20 });
        expect(metrics.failed).toEqual({ count: 1, measuredCount: 1, medianAgeDays: 8, oldestAgeDays: 8 });
        expect(metrics.cancelled).toEqual({ count: 1, measuredCount: 1, medianAgeDays: 2, oldestAgeDays: 2 });
    });

    it('a missing receipt: N/D with cause, and the unresolved cases still show', () => {
        const metrics = buildRmaReceiptMetrics([sample(C.OPEN, 5), sample(C.FAILED, 7)]);
        expect(metrics).toMatchObject({ medianDays: null, n: 0, unavailableReason: 'no_received_cases' });
        expect(metrics.open.count).toBe(1);
        expect(metrics.failed.count).toBe(1);
    });

    it('an empty cohort is N/D with its cause', () => {
        expect(buildRmaReceiptMetrics([])).toMatchObject({ medianDays: null, n: 0, unavailableReason: 'empty_cohort' });
    });

    it('received without approval is N/D with its cause when nothing else can be measured, and is counted apart otherwise', () => {
        expect(buildRmaReceiptMetrics([sample(C.RECEIVED_WITHOUT_APPROVAL, null)])).toMatchObject({ medianDays: null, unavailableReason: 'missing_approval', receivedWithoutApprovalCount: 1 });
        expect(buildRmaReceiptMetrics([sample(C.RECEIVED_WITHOUT_APPROVAL, null), sample(C.RECEIVED, 6)])).toMatchObject({ medianDays: 6, n: 1, receivedWithoutApprovalCount: 1 });
    });

    it('a missing CRM correlation is reported but does not invalidate the value', () => {
        const metrics = buildRmaReceiptMetrics([sample(C.RECEIVED, 2, false), sample(C.RECEIVED, 4, true), sample(C.OPEN, 1, false)]);
        expect(metrics).toMatchObject({ medianDays: 3, withoutCrmCorrelationCount: 2 });
    });

    it('inconsistent dates are left out of the median and counted', () => {
        expect(buildRmaReceiptMetrics([sample(C.RECEIVED, 5), sample(C.INCONSISTENT_DATES, null)])).toMatchObject({ medianDays: 5, inconsistentDatesCount: 1 });
    });
});
