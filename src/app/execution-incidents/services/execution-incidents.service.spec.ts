import { describe, expect, it, vi } from 'vitest';
import type { ExecutionIncidentRow } from '../domain/execution-incident-rate.js';
import { ExecutionIncidentsService } from './execution-incidents.service.js';

const at = (minutes: number) => new Date(Date.UTC(2026, 10, 10, 12, minutes));
let next = 1;
function incident(dispatchId: number, overrides: Partial<ExecutionIncidentRow> = {}): ExecutionIncidentRow {
    const id = next++;
    return {
        dispatchIncidentId: `id-${String(id).padStart(4, '0')}`, dispatchId, occurredAt: at(id), executionStartedAt: at(0), reasonCode: 'INC-X',
        causalClass: 'customer', confirmedByVehicleFailure: false, severity: 'low', countsAsAttempt: true, reconstructed: false, ...overrides,
    };
}

function build(parts: { starts?: number[]; incidents?: ExecutionIncidentRow[]; withoutStart?: number } = {}) {
    const repository = {
        listStarts: vi.fn().mockResolvedValue((parts.starts ?? []).map((dispatchId) => ({ dispatchId, status: 'delivered', rescheduled: false }))),
        listIncidents: vi.fn().mockResolvedValue(parts.incidents ?? []),
        countWithoutStartEvent: vi.fn().mockResolvedValue(parts.withoutStart ?? 0),
    };
    const rules = { evaluate: vi.fn().mockResolvedValue({ status: 'warning', ruleVersionId: 12 }) };
    return { service: new ExecutionIncidentsService(repository as any, rules as any), repository, rules };
}
const range = { from: '2026-11-01', to: '2026-11-30' };

describe('ExecutionIncidentsService', () => {
    it('reports events and affected deliveries apart: three events of one delivery are 1 in the rate and 3 events', async () => {
        const { service } = build({ starts: [1, 2, 3, 4], incidents: [incident(1), incident(1), incident(1)] });
        const report = await service.getReport(range);
        expect(report.kpi).toMatchObject({ code: 'execution_incident_rate', numerator: 1, denominator: 4, n: 4, value: 25, available: true });
        expect(report.summary).toMatchObject({ eventCount: 3, affectedDispatchCount: 1, startedDispatchCount: 4 });
        expect(report.events.meta.total).toBe(3);
    });

    it('judges the rate with the rule of the LAST day of the period, its zone and its sample', async () => {
        const { service, rules } = build({ starts: [1, 2], incidents: [incident(1)] });
        const report = await service.getReport({ ...range, zoneId: 5 }, { now: new Date('2026-12-15T15:00:00Z') });
        expect(rules.evaluate).toHaveBeenCalledWith('execution_incident_rate', { date: '2026-11-30', zoneId: 5, value: 50, sample: 2, unavailableReason: undefined });
        expect(report.evaluation).toEqual({ status: 'warning', ruleVersionId: 12 });
    });

    describe('the day whose rule judges the rate is never a day that has not come yet', () => {
        const NOW = new Date('2026-11-30T15:00:00Z'); // 11:00 on 30 November in Bolivia
        const dayOf = async (to: string, now: Date = NOW) => {
            const { service, rules } = build({ starts: [1], incidents: [] });
            await service.getReport({ from: '2026-11-01', to }, { now });
            return rules.evaluate.mock.calls[0][1].date;
        };

        it('a period that has not ended (its end is in the future) is judged with the rule of TODAY, not with one scheduled for later', async () => {
            expect(await dayOf('2026-12-31')).toBe('2026-11-30');
            expect(await dayOf('2027-06-30')).toBe('2026-11-30');
        });

        it('a period that ends today is judged with the rule of today', async () => {
            expect(await dayOf('2026-11-30')).toBe('2026-11-30');
        });

        it('a past period keeps the rule of its last day: a later rule does not repaint it', async () => {
            expect(await dayOf('2026-11-29')).toBe('2026-11-29');
            expect(await dayOf('2021-06-30')).toBe('2021-06-30');
        });

        it('today is the Bolivia day, not the UTC one: at 02:00 UTC on 1 December it is still 30 November in La Paz', async () => {
            const lateNight = new Date('2026-12-01T02:00:00Z');
            expect(await dayOf('2026-12-31', lateNight)).toBe('2026-11-30');
            expect(await dayOf('2026-12-01', lateNight)).toBe('2026-11-30');
        });
    });

    it('passes the N/D cause to the evaluation so the status is Sin datos', async () => {
        const { service, rules } = build({ withoutStart: 2 });
        const report = await service.getReport(range);
        expect(report.kpi).toMatchObject({ available: false, reason: 'execution_start_not_recorded', value: null });
        expect(rules.evaluate.mock.calls[0][1]).toMatchObject({ value: undefined, sample: 0, unavailableReason: 'execution_start_not_recorded' });
        expect(report.withoutStartEventCount).toBe(2);
    });

    it('does not judge a slice: a cause, severity or attempt filter leaves the evaluation out', async () => {
        for (const narrowing of [{ causalClass: 'vehicle' as const }, { severity: 'high' as const }, { countsAsAttempt: false }]) {
            const { service, rules } = build({ starts: [1], incidents: [incident(1)] });
            const report = await service.getReport({ ...range, ...narrowing });
            expect(report.evaluation).toBeNull();
            expect(rules.evaluate).not.toHaveBeenCalled();
            expect(report.kpi.denominator).toBe(1);
        }
    });

    it('hands the filters to the repository and echoes them, with null for the ones not given', async () => {
        const { service, repository } = build();
        const filters = { ...range, zoneId: 2, causalClass: 'product' as const };
        const report = await service.getReport(filters);
        expect(repository.listStarts).toHaveBeenCalledWith(filters);
        expect(repository.listIncidents).toHaveBeenCalledWith(filters);
        expect(report.filters).toEqual({ zoneId: 2, causalClass: 'product', severity: null, countsAsAttempt: null });
        expect(report.period).toEqual({ from: '2026-11-01', to: '2026-11-30', timeZone: 'America/La_Paz' });
    });

    it('paginates only the event detail: the rate covers every event', async () => {
        const { service } = build({ starts: [1, 2, 3], incidents: [incident(1), incident(2), incident(3)] });
        const report = await service.getReport(range, { page: 2, limit: 2, order: 'asc' });
        expect(report.events.data.map((item) => item.dispatchId)).toEqual([3]);
        expect(report.kpi.numerator).toBe(3);
    });
});
