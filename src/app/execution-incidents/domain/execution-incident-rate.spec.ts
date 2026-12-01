import { describe, expect, it } from 'vitest';
import { KpiUnavailableReason } from '../../quality-kpis/domain/kpi.js';
import {
    executionIncidentRateKpi, pageOfIncidents, summarizeExecutionIncidents, toIncidentItems, unavailableReason,
    type ExecutionIncidentRow,
} from './execution-incident-rate.js';

let next = 1;
const at = (minutes: number) => new Date(Date.UTC(2026, 10, 10, 12, minutes));

function incident(dispatchId: number, overrides: Partial<ExecutionIncidentRow> = {}): ExecutionIncidentRow {
    const id = next++;
    return {
        dispatchIncidentId: `00000000-0000-7000-8000-${String(id).padStart(12, '0')}`, dispatchId, occurredAt: at(id), executionStartedAt: at(0),
        reasonCode: 'INC-CUSTOMER-ABSENT', causalClass: 'customer', confirmedByVehicleFailure: false, severity: 'low', countsAsAttempt: true,
        reconstructed: false, ...overrides,
    };
}
const starts = (...ids: number[]) => ids.map((dispatchId) => ({ dispatchId, status: 'delivered', rescheduled: false }));

describe('summarizeExecutionIncidents', () => {
    it('a dispatch with three events adds one to the rate and three to the events', () => {
        const summary = summarizeExecutionIncidents(starts(1, 2, 3, 4), [incident(1), incident(1), incident(1), incident(2)]);
        expect(summary).toMatchObject({ startedDispatchCount: 4, affectedDispatchCount: 2, eventCount: 4 });
        const kpi = executionIncidentRateKpi(summary, 0);
        expect([kpi.numerator, kpi.denominator, kpi.n, kpi.value, kpi.available]).toEqual([2, 4, 4, 50, true]);
    });

    it('counts the same incident id once even if it comes twice', () => {
        const row = incident(1);
        const summary = summarizeExecutionIncidents(starts(1, 2), [row, { ...row }]);
        expect(summary).toMatchObject({ affectedDispatchCount: 1, eventCount: 1 });
    });

    it('leaves out the incident of a delivery that is not in the cohort', () => {
        const summary = summarizeExecutionIncidents(starts(1), [incident(1), incident(99)]);
        expect(summary).toMatchObject({ startedDispatchCount: 1, affectedDispatchCount: 1, eventCount: 1 });
    });

    it('counts a start once per dispatch', () => {
        expect(summarizeExecutionIncidents(starts(1, 1, 2), []).startedDispatchCount).toBe(2);
    });

    it('a dispatch with two causes is in each cause but once in the total', () => {
        const summary = summarizeExecutionIncidents(starts(1, 2), [
            incident(1, { causalClass: 'customer' }), incident(1, { causalClass: 'product' }), incident(2, { causalClass: 'product' }),
        ]);
        const cause = (key: string) => summary.byCause.find((entry) => entry.key === key);
        expect(cause('customer')).toMatchObject({ eventCount: 1, dispatchCount: 1 });
        expect(cause('product')).toMatchObject({ eventCount: 2, dispatchCount: 2 });
        expect(summary.affectedDispatchCount).toBe(2);
        expect(summary.byCause.reduce((sum, entry) => sum + entry.dispatchCount, 0)).toBe(3);
        expect(summary.byCause.map((entry) => entry.key)).toEqual(['customer', 'dispatch', 'vehicle', 'product', 'other']);
    });

    it('a vehicle cause confirmed by a breakdown and a cause without attribution are told apart', () => {
        const summary = summarizeExecutionIncidents(starts(1, 2, 3), [
            incident(1, { causalClass: 'vehicle', confirmedByVehicleFailure: true }),
            incident(2, { causalClass: 'other' }), incident(3, { causalClass: 'other' }),
        ]);
        expect(summary).toMatchObject({ confirmedByVehicleFailureEventCount: 1, unattributedEventCount: 2 });
        expect(summary.byCause.find((entry) => entry.key === 'vehicle')).toMatchObject({ eventCount: 1, dispatchCount: 1 });
    });

    it('separates the incident that is also a failed attempt from the one that is not', () => {
        const summary = summarizeExecutionIncidents(starts(1, 2), [incident(1, { countsAsAttempt: true }), incident(1, { countsAsAttempt: false }), incident(2, { countsAsAttempt: false })]);
        expect(summary.countingAsAttempt).toEqual({ eventCount: 1, dispatchCount: 1 });
        expect(summary.notCountingAsAttempt).toEqual({ eventCount: 2, dispatchCount: 2 });
        expect(summary.affectedDispatchCount).toBe(2);
    });

    it('counts severity and reconstructed events apart', () => {
        const summary = summarizeExecutionIncidents(starts(1, 2), [incident(1, { severity: 'high', reconstructed: true }), incident(2, { severity: 'low' })]);
        expect(summary.bySeverity).toEqual([{ key: 'low', eventCount: 1, dispatchCount: 1 }, { key: 'high', eventCount: 1, dispatchCount: 1 }]);
        expect(summary.reconstructedEventCount).toBe(1);
    });

    it('an incident after the end of the period still counts: the cohort is placed by the start, not by the incident', () => {
        const late = incident(1, { occurredAt: new Date(Date.UTC(2026, 11, 5)), executionStartedAt: at(0) });
        expect(summarizeExecutionIncidents(starts(1), [late]).affectedDispatchCount).toBe(1);
    });
});

describe('executionIncidentRateKpi (N/D)', () => {
    it('is N/D with empty_cohort when nothing started and nothing is missing', () => {
        const kpi = executionIncidentRateKpi(summarizeExecutionIncidents([], []), 0);
        expect([kpi.available, kpi.value, kpi.reason, kpi.n]).toEqual([false, null, KpiUnavailableReason.EMPTY_COHORT, 0]);
    });

    it('is N/D with execution_start_not_recorded when nothing started but deliveries lack their start', () => {
        const kpi = executionIncidentRateKpi(summarizeExecutionIncidents([], []), 3);
        expect([kpi.available, kpi.value, kpi.reason]).toEqual([false, null, KpiUnavailableReason.EXECUTION_START_NOT_RECORDED]);
    });

    it('is a rate, not N/D, when some deliveries lack their start but others started', () => {
        expect(unavailableReason(2, 5)).toBeNull();
        const kpi = executionIncidentRateKpi(summarizeExecutionIncidents(starts(1, 2), [incident(1)]), 5);
        expect([kpi.available, kpi.value]).toEqual([true, 50]);
    });

    it('a cohort with deliveries and no incident is a real 0, not N/D', () => {
        const kpi = executionIncidentRateKpi(summarizeExecutionIncidents(starts(1, 2), []), 0);
        expect([kpi.available, kpi.value, kpi.numerator, kpi.denominator]).toEqual([true, 0, 0, 2]);
    });

    it('keeps the 99.9 rule: one unaffected delivery never shows 100', () => {
        const ids = Array.from({ length: 2000 }, (_, i) => i + 1);
        const rows = ids.slice(0, 1999).map((id) => incident(id));
        expect(executionIncidentRateKpi(summarizeExecutionIncidents(starts(...ids), rows), 0).value).toBe(99.9);
    });
});

describe('the event detail', () => {
    it('lists one item per incident, newest first, with no personal fields', () => {
        const a = incident(1); const b = incident(2); const c = incident(2);
        const items = toIncidentItems([a, b, c, { ...b }], 'desc');
        expect(items.map((item) => item.dispatchIncidentId)).toEqual([c.dispatchIncidentId, b.dispatchIncidentId, a.dispatchIncidentId]);
        expect(Object.keys(items[0]).sort()).toEqual([
            'causalClass', 'confirmedByVehicleFailure', 'countsAsAttempt', 'dispatchId', 'dispatchIncidentId', 'executionStartedAt',
            'occurredAt', 'reasonCode', 'reconstructed', 'severity',
        ]);
    });

    it('orders ties by incident id so the page is stable', () => {
        const same = at(5);
        const x = incident(1, { occurredAt: same }); const y = incident(2, { occurredAt: same });
        expect(toIncidentItems([y, x], 'asc').map((item) => item.dispatchId)).toEqual([1, 2]);
        expect(toIncidentItems([x, y], 'desc').map((item) => item.dispatchId)).toEqual([2, 1]);
    });

    it('paginates and a page past the end is empty', () => {
        const rows = [incident(1), incident(2), incident(3)];
        expect(pageOfIncidents(rows, 'asc', 2, 2)).toMatchObject({ data: [{ dispatchId: 3 }], meta: { page: 2, limit: 2, pages: 2, total: 3 } });
        expect(pageOfIncidents(rows, 'asc', 5, 2).data).toEqual([]);
    });
});
