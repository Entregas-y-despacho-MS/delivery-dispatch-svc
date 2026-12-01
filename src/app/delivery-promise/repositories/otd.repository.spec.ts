import { describe, expect, it, vi } from 'vitest';
import { emptyPromiseOtdCounts } from '../domain/promise-otd-rule.js';
import { MEASURED_COHORT_CTE, OTD_DELIVERED_AT_SQL, OtdRepository, PROMISE_COHORT_SQL } from './otd.repository.js';

const NOW = new Date('2026-11-20T15:00:00Z');

function repositoryAnswering(rows: unknown[]) {
    const query = vi.fn().mockResolvedValue(rows);
    return { repository: new OtdRepository({ query } as never), query };
}

describe('OtdRepository.countPromiseCohort', () => {
    it('sends the range, the three optional filters and the moment of the cut, in that order', async () => {
        const { repository, query } = repositoryAnswering([{}]);
        await repository.countPromiseCohort({ from: '2026-11-01', to: '2026-11-30', zoneId: 3, serviceLevelId: 2, status: 'assigned' }, NOW);
        expect(query).toHaveBeenCalledWith(PROMISE_COHORT_SQL, ['2026-11-01', '2026-11-30', 3, 2, 'assigned', NOW]);
    });

    it('sends NULL for a filter that was not asked', async () => {
        const { repository, query } = repositoryAnswering([{}]);
        await repository.countPromiseCohort({ from: '2026-11-01', to: '2026-11-30' }, NOW);
        expect(query.mock.calls[0][1]).toEqual(['2026-11-01', '2026-11-30', null, null, null, NOW]);
    });

    it('maps the counts of the row', async () => {
        const { repository } = repositoryAnswering([
            { on_time: 35, late: 3, open_overdue: 2, closed_undelivered: 2, excluded_by_cancellation: 3, replaced_after_expiry: 4, reconstructed: 1, unmeasurable: 5 },
        ]);
        expect(await repository.countPromiseCohort({ from: '2026-11-01', to: '2026-11-30' }, NOW)).toEqual({
            onTime: 35,
            late: 3,
            openOverdue: 2,
            closedUndelivered: 2,
            excludedByCancellation: 3,
            replacedAfterExpiry: 4,
            reconstructed: 1,
            unmeasurable: 5,
        });
    });

    it('answers zeros when the query returns no row', async () => {
        const { repository } = repositoryAnswering([]);
        expect(await repository.countPromiseCohort({ from: '2026-11-01', to: '2026-11-30' }, NOW)).toEqual(emptyPromiseOtdCounts());
    });

    it('measures the promise of the history, not the window the dispatch holds today', () => {
        expect(PROMISE_COHORT_SQL).toContain('FROM dispatch_measured_promises mp');
        expect(PROMISE_COHORT_SQL).toContain('mp.window_end <');
        expect(PROMISE_COHORT_SQL).not.toContain('d.scheduled_window_start AS window_start');
    });

    it('only measures promises that already expired, and only the delivery type', () => {
        expect(PROMISE_COHORT_SQL).toContain('mp.window_end < $6::timestamptz');
        expect(PROMISE_COHORT_SQL).toContain("t.name = 'delivery'");
    });

    it('classifies each delivery once, with the open ones in the cohort and the cancellations by the history rule', () => {
        expect(PROMISE_COHORT_SQL).toContain("WHEN m.excluded THEN 'excluded'");
        expect(PROMISE_COHORT_SQL).toContain('m.closed_at BETWEEN m.window_start AND m.window_end');
        expect(PROMISE_COHORT_SQL).toContain("ELSE 'open_overdue'");
        expect(PROMISE_COHORT_SQL).toContain("'not_delivered'");
        expect(PROMISE_COHORT_SQL).toContain("'cancelled'");
    });

    it('counts the notified deliveries with no history apart, so the rate can be N/D', () => {
        expect(PROMISE_COHORT_SQL).toContain('d.promise_notified_at IS NOT NULL');
        expect(PROMISE_COHORT_SQL).toContain('NOT EXISTS (SELECT 1 FROM dispatch_promise_events e WHERE e.dispatch_id = d.dispatch_id)');
    });

    it('derives the shift from the Bolivia hour of the window start', () => {
        expect(MEASURED_COHORT_CTE).toContain("EXTRACT(HOUR FROM m.window_start AT TIME ZONE 'America/La_Paz') < 12");
    });
});

describe('OtdRepository.countDeliveredAt', () => {
    it('runs its own query with the same parameters and maps the same counts', async () => {
        const query = vi.fn().mockResolvedValue([{ eligible: 5, on_time: 4, invalid_window: 1, excluded_cancellations: 2, unreconstructable_cancellations: 0, rescheduled_promise: 1 }]);
        const repository = new OtdRepository({ query } as never);
        const counts = await repository.countDeliveredAt({ from: '2026-11-01', to: '2026-11-30', zoneId: 3 }, NOW);
        expect(query).toHaveBeenCalledWith(OTD_DELIVERED_AT_SQL, ['2026-11-01', '2026-11-30', 3, null, null, NOW]);
        expect(counts).toEqual({ eligible: 5, onTime: 4, invalidWindow: 1, excludedCancellations: 2, unreconstructableCancellations: 0, rescheduledPromise: 1 });
    });

    it('measures closing time, only delivered and cancelled ones, and nothing after the cut', () => {
        expect(OTD_DELIVERED_AT_SQL).toContain('d.closed_at >=');
        expect(OTD_DELIVERED_AT_SQL).toContain("s.name IN ('delivered', 'cancelled')");
        expect(OTD_DELIVERED_AT_SQL).toContain('d.closed_at <= $6::timestamptz');
    });
});
