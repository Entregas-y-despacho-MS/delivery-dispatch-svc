import { describe, expect, it, vi } from 'vitest';
import { OtdCaseOutcome } from '../domain/otd-series.js';
import { CASES_COUNT_SQL, CASES_PAGE_SQL, OtdCasesRepository } from './otd-cases.repository.js';

const NOW = new Date('2026-11-20T15:00:00Z');
const FILTERS = { from: '2026-11-01', to: '2026-11-30', zoneId: 3 };
const COMMON = ['2026-11-01', '2026-11-30', 3, null, null, NOW];

function repositoryAnswering(rows: unknown[]) {
    const query = vi.fn().mockResolvedValue(rows);
    return { repository: new OtdCasesRepository({ query } as never), query };
}

describe('OtdCasesRepository', () => {
    it('counts and pages with the common parameters of the cohort, the outcome, the page size and the offset', async () => {
        const { repository, query } = repositoryAnswering([{ total: 7 }]);
        expect(await repository.count(FILTERS, NOW, OtdCaseOutcome.LATE)).toBe(7);
        await repository.page(FILTERS, NOW, OtdCaseOutcome.LATE, 20, 40);
        expect(query).toHaveBeenNthCalledWith(1, CASES_COUNT_SQL, [...COMMON, 'late']);
        expect(query).toHaveBeenNthCalledWith(2, CASES_PAGE_SQL, [...COMMON, 'late', 20, 40]);
    });

    it('sends NULL when no outcome was asked: the cohort of the rate, without the excluded cancellations', async () => {
        const { repository, query } = repositoryAnswering([]);
        await repository.page(FILTERS, NOW, null, 20, 0);
        expect(query.mock.calls[0][1]).toEqual([...COMMON, null, 20, 0]);
        expect(CASES_PAGE_SQL).toContain("($7::text IS NULL AND c.outcome <> 'excluded')");
    });

    it('asks the classified cohort for «excluded» when the cancellations left out are requested', async () => {
        const { repository, query } = repositoryAnswering([]);
        await repository.page(FILTERS, NOW, OtdCaseOutcome.EXCLUDED_BY_CANCELLATION, 20, 0);
        expect(query.mock.calls[0][1][6]).toBe('excluded');
    });

    it('answers zero when the count returns no row', async () => {
        const { repository } = repositoryAnswering([]);
        expect(await repository.count(FILTERS, NOW, null)).toBe(0);
    });

    it('maps a row, with the outcome named as the API names it', async () => {
        const closed = new Date('2026-11-10T12:00:00Z');
        const { repository } = repositoryAnswering([
            {
                dispatch_id: 5, tracking_code: null, outcome: 'excluded', status: 'cancelled', shift: 'afternoon', closed_at: closed, minutes_overdue: null,
                zone_id: null, zone_name: null, service_level_id: 2, service_level_name: 'express',
                window_start: new Date('2026-11-10T18:00:00Z'), window_end: new Date('2026-11-10T20:00:00Z'), source: 'customer_reschedule', requested_by: 'customer',
                promise_count: 2, replaced_after_expiry: false, reconstructed: true, cancelled_at: closed, cancellation_source: 'coordinator_cancellation', cancellation_requested_by: null,
            },
        ]);
        const [row] = await repository.page(FILTERS, NOW, OtdCaseOutcome.EXCLUDED_BY_CANCELLATION, 20, 0);
        expect(row).toMatchObject({ dispatchId: 5, outcome: 'excluded_by_cancellation', zoneId: null, serviceLevelName: 'express', requestedBy: 'customer', reconstructed: true, cancellationSource: 'coordinator_cancellation' });
    });

    it('reads the same classified cohort as the report, oldest expired promise first, with a stable order', () => {
        expect(CASES_PAGE_SQL).toContain('FROM dispatch_measured_promises mp');
        expect(CASES_PAGE_SQL).toContain('ORDER BY c.window_end ASC, c.dispatch_id ASC');
        expect(CASES_PAGE_SQL).toContain('LIMIT $8::int OFFSET $9::int');
    });

    it('measures the minutes past the promise only for an open overdue or a late case', () => {
        expect(CASES_PAGE_SQL).toContain("WHEN c.outcome = 'open_overdue' THEN FLOOR(EXTRACT(EPOCH FROM ($6::timestamptz - c.window_end)) / 60)::int");
        expect(CASES_PAGE_SQL).toContain("WHEN c.outcome = 'late' AND c.closed_at > c.window_end");
    });
});
