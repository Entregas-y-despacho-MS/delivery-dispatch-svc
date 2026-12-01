import { describe, expect, it, vi } from 'vitest';
import type { ExecutionIncidentRow, ExecutionStartRow } from '../../execution-incidents/domain/execution-incident-rate.js';
import type { ComplaintCaseRow } from '../domain/case-quality.js';
import { KpiUnavailableReason } from '../domain/kpi.js';
import type { PromiseCohortRow } from '../repositories/quality.repository.js';
import { QualityKpisService } from './quality-kpis.service.js';

let nextId = 1;
const at = (minutes: number) => new Date(Date.UTC(2026, 10, 10, 12, minutes));
const start = (dispatchId: number, overrides: Partial<ExecutionStartRow> = {}): ExecutionStartRow => ({ dispatchId, status: 'delivered', rescheduled: false, ...overrides });
const incident = (dispatchId: number, overrides: Partial<ExecutionIncidentRow> = {}): ExecutionIncidentRow => {
    const id = nextId++;
    return { dispatchIncidentId: `i-${id}`, dispatchId, occurredAt: at(id), executionStartedAt: at(0), reasonCode: 'INC-X', causalClass: 'customer', confirmedByVehicleFailure: false, severity: 'low', countsAsAttempt: true, reconstructed: false, ...overrides };
};
const cohort = (dispatchId: number, windowChanged: boolean | null = null, cancelled = false): PromiseCohortRow => ({ dispatchId, cancelled, windowChanged });
const caseRow = (caseId: number, dispatchId: number, overrides: Partial<ComplaintCaseRow> = {}): ComplaintCaseRow =>
    ({ caseId, dispatchId, reasonCode: 'DAMAGED', investigationStatus: 'received', openedAt: new Date('2026-11-20T10:00:00Z'), investigationStartedAt: null, decidedAt: null, ...overrides });

const NOW = new Date('2026-11-24T12:00:00Z');
const FILTERS = { from: '2026-11-01', to: '2026-11-30' };

interface Fixture {
    cohortRows?: PromiseCohortRow[];
    delivered?: { dispatchId: number; rescheduled: boolean }[];
    starts?: ExecutionStartRow[];
    incidents?: ExecutionIncidentRow[];
    withoutStart?: number;
    cases?: ComplaintCaseRow[];
    scores?: number[];
}

function build(fixture: Fixture = {}) {
    const executions = {
        listStarts: vi.fn().mockResolvedValue(fixture.starts ?? []),
        listIncidents: vi.fn().mockResolvedValue(fixture.incidents ?? []),
        countWithoutStartEvent: vi.fn().mockResolvedValue(fixture.withoutStart ?? 0),
    };
    const quality = {
        listPromiseCohort: vi.fn().mockResolvedValue(fixture.cohortRows ?? []),
        listDeliveredCohort: vi.fn().mockResolvedValue(fixture.delivered ?? []),
        listComplaintCases: vi.fn().mockResolvedValue(fixture.cases ?? []),
        listRatingScores: vi.fn().mockResolvedValue(fixture.scores ?? []),
    };
    return { service: new QualityKpisService(executions as any, quality as any), executions, quality };
}

describe('QualityKpisService.getQualityKpis', () => {
    // 4 delivery dispatches in the promise cohort; d1 rescheduled twice (window) + once (route only); d2 rescheduled once; d4 cancelled.
    const referenceCohort = [cohort(1, true), cohort(1, true), cohort(1, false), cohort(2, true), cohort(3), cohort(4, true, true)];
    // 3 deliveries started: d1 has two incidents, d2 none, d3 one.
    const referenceStarts = [start(1, { rescheduled: true }), start(2), start(3, { status: 'not_delivered' })];
    const referenceIncidents = [incident(1), incident(1), incident(3)];

    it('recomputes the reference case by hand: 3 deliveries started, 2 with incident (66.7) and 3 events apart; 2 of 3 eligible rescheduled (66.7); 2 cases over 10 delivered (20)', () => {
        const { service } = build({
            cohortRows: referenceCohort, starts: referenceStarts, incidents: referenceIncidents,
            delivered: Array.from({ length: 10 }, (_, i) => ({ dispatchId: 100 + i, rescheduled: false })),
            cases: [caseRow(1, 100), caseRow(2, 101)], scores: [5, 4, 3],
        });
        return service.getQualityKpis(FILTERS, { ratingsAuthorized: true, now: NOW }).then((report) => {
            const { incidentRate, rescheduleRate, complaintRate, ratingAverage } = report.kpis;
            expect([incidentRate.numerator, incidentRate.denominator, incidentRate.value]).toEqual([2, 3, 66.7]);
            expect(report.details.executionIncidents).toMatchObject({ startedDispatchCount: 3, affectedDispatchCount: 2, eventCount: 3, withoutStartEventCount: 0 });
            expect([rescheduleRate.numerator, rescheduleRate.denominator, rescheduleRate.value]).toEqual([2, 3, 66.7]);
            expect(report.details.reschedules).toMatchObject({ rescheduleEventCount: 3, reassignmentOnlyCount: 1, eligibleDispatchCount: 3 });
            expect([complaintRate.numerator, complaintRate.denominator, complaintRate.n, complaintRate.value]).toEqual([2, 10, 10, 20]);
            expect(ratingAverage).toMatchObject({ value: 4, n: 3 });
            expect(report.period).toEqual({ from: '2026-11-01', to: '2026-11-30', timeZone: 'America/La_Paz' });
        });
    });

    it('shows N/D with the cause when nothing started: execution_start_not_recorded if deliveries lack their start, else empty_cohort', async () => {
        const missing = await build({ withoutStart: 2 }).service.getQualityKpis(FILTERS, { ratingsAuthorized: false, now: NOW });
        expect(missing.kpis.incidentRate).toMatchObject({ available: false, value: null, reason: KpiUnavailableReason.EXECUTION_START_NOT_RECORDED });
        expect(missing.details.executionIncidents.withoutStartEventCount).toBe(2);
        const empty = await build().service.getQualityKpis(FILTERS, { ratingsAuthorized: false, now: NOW });
        expect(empty.kpis.incidentRate).toMatchObject({ available: false, value: null, reason: KpiUnavailableReason.EMPTY_COHORT });
    });

    it('omits the rating with its cause when the caller is not authorized, and the response rate is N/D', async () => {
        const { service, quality } = build({ delivered: [{ dispatchId: 1, rescheduled: false }], scores: [5] });
        const report = await service.getQualityKpis(FILTERS, { ratingsAuthorized: false, now: NOW });
        expect(report.kpis.ratingAverage).toMatchObject({ available: false, value: null, n: 0, reason: KpiUnavailableReason.RATING_NOT_AUTHORIZED });
        expect(quality.listRatingScores).not.toHaveBeenCalled();
        expect(report.kpis.responseRate).toMatchObject({ available: false, reason: KpiUnavailableReason.RESPONSE_OPPORTUNITY_NOT_RECORDED });
    });

    it('is Sin datos, not 0, with nothing in the period (the incident rate is N/D, as the story asks); open cases stay as a count', async () => {
        const empty = await build().service.getQualityKpis(FILTERS, { ratingsAuthorized: true, now: NOW });
        expect(empty.kpis.incidentRate).toMatchObject({ available: false, value: null });
        for (const kpi of [empty.kpis.rescheduleRate, empty.kpis.complaintRate, empty.kpis.investigationTime, empty.kpis.ratingAverage]) {
            expect(kpi).toMatchObject({ available: true, value: null });
        }
        const open = await build({ delivered: [{ dispatchId: 1, rescheduled: false }], cases: [caseRow(1, 1)] }).service.getQualityKpis(FILTERS, { ratingsAuthorized: true, now: NOW });
        expect(open.details.complaints.open).toEqual({ count: 1, oldestAgeMinutes: (4 * 24 + 2) * 60 });
        expect(open.kpis.investigationTime).toMatchObject({ available: true, value: null, n: 0 });
    });

    it('«reprogramación» filter keeps only the dispatches whose window changed, on every indicator', async () => {
        const { service, quality, executions } = build({
            cohortRows: referenceCohort, starts: referenceStarts, incidents: referenceIncidents,
            delivered: [{ dispatchId: 1, rescheduled: true }, { dispatchId: 5, rescheduled: false }],
        });
        const report = await service.getQualityKpis({ ...FILTERS, rescheduled: true }, { ratingsAuthorized: true, now: NOW });
        expect(executions.listStarts).toHaveBeenCalledWith(expect.objectContaining({ rescheduled: true }));
        expect(report.kpis.rescheduleRate).toMatchObject({ numerator: 2, denominator: 2, value: 100 });
        expect(quality.listComplaintCases).toHaveBeenCalledWith([1]);

        const notRescheduled = await service.getQualityKpis({ ...FILTERS, rescheduled: false }, { ratingsAuthorized: true, now: NOW });
        expect(notRescheduled.kpis.rescheduleRate).toMatchObject({ numerator: 0, denominator: 1, value: 0 });
        expect(quality.listComplaintCases).toHaveBeenLastCalledWith([5]);
    });

    it('«motivo» filter is handed to the incidents query and leaves the denominator: the deliveries that started', async () => {
        const { service, executions } = build({ cohortRows: referenceCohort, starts: referenceStarts, incidents: [incident(3)] });
        const report = await service.getQualityKpis({ ...FILTERS, incidentReasonId: 7 }, { ratingsAuthorized: true, now: NOW });
        expect(executions.listIncidents).toHaveBeenCalledWith(expect.objectContaining({ incidentReasonId: 7 }));
        expect(report.kpis.incidentRate).toMatchObject({ numerator: 1, denominator: 3, value: 33.3 });
        expect(report.filters).toMatchObject({ incidentReasonId: 7, rescheduled: null });
    });

    it('passes the zone and status filters to the executions and the cohorts, never the service level', async () => {
        const { service, executions, quality } = build();
        await service.getQualityKpis({ ...FILTERS, zoneId: 3, status: 'delivered' }, { ratingsAuthorized: true, now: NOW });
        const expected = { from: '2026-11-01', to: '2026-11-30', zoneId: 3, status: 'delivered' };
        expect(executions.listStarts).toHaveBeenCalledWith(expect.objectContaining(expected));
        expect(executions.countWithoutStartEvent).toHaveBeenCalledWith(expect.objectContaining({ zoneId: 3 }));
        expect(quality.listPromiseCohort).toHaveBeenCalledWith(expected);
        expect(quality.listDeliveredCohort).toHaveBeenCalledWith(expected);
    });

    it('a cancelled dispatch is not an eligible dispatch, and its reschedules are not counted', async () => {
        const { service } = build({ cohortRows: [cohort(4, true, true), cohort(5)] });
        const report = await service.getQualityKpis(FILTERS, { ratingsAuthorized: true, now: NOW });
        expect(report.kpis.rescheduleRate).toMatchObject({ numerator: 0, denominator: 1 });
        expect(report.details.reschedules.rescheduleEventCount).toBe(0);
    });
    it('«motivo» of the complaint narrows the cases, not the delivered dispatches (the denominator)', async () => {
        const { service } = build({
            delivered: Array.from({ length: 4 }, (_, i) => ({ dispatchId: 100 + i, rescheduled: false })),
            cases: [caseRow(1, 100, { reasonCode: 'DAMAGED' }), caseRow(2, 101, { reasonCode: 'MISSING' }), caseRow(3, 102, { reasonCode: 'damaged' })],
        });
        const report = await service.getQualityKpis({ ...FILTERS, reasonCode: ' Damaged ' }, { ratingsAuthorized: true, now: NOW });
        expect(report.kpis.complaintRate).toMatchObject({ numerator: 2, denominator: 4, value: 50 });
        expect(report.filters.reasonCode).toBe('Damaged');
        expect(report.tables.cases.data.map((c) => c.caseId)).toEqual([3, 1]);
    });

    it('tables: cases and dispatches apart, paginated and ordered by id, with the same filters', async () => {
        const { service } = build({
            cohortRows: referenceCohort, starts: referenceStarts, incidents: referenceIncidents,
            delivered: [{ dispatchId: 100, rescheduled: false }], cases: [caseRow(1, 100), caseRow(2, 100)],
        });
        const first = await service.getQualityKpis(FILTERS, { ratingsAuthorized: true, now: NOW, page: 1, limit: 2, order: 'asc' });
        expect(first.tables.dispatches.meta).toEqual({ page: 1, limit: 2, pages: 2, total: 3 });
        expect(first.tables.dispatches.data.map((d) => d.dispatchId)).toEqual([1, 2]);
        expect(first.tables.dispatches.data[0]).toEqual({ dispatchId: 1, status: 'delivered', incidentEventCount: 2, withIncident: true, rescheduled: true });
        expect(first.tables.dispatches.data[1]).toEqual({ dispatchId: 2, status: 'delivered', incidentEventCount: 0, withIncident: false, rescheduled: false });
        expect(first.tables.cases.meta.total).toBe(2);
        const second = await service.getQualityKpis(FILTERS, { ratingsAuthorized: true, now: NOW, page: 2, limit: 2, order: 'desc' });
        expect(second.tables.dispatches.data.map((d) => d.dispatchId)).toEqual([1]);
    });

    it('tables are empty (not an error) with nothing in the period, and the sources omit the rating when it is not authorized', async () => {
        const report = await build().service.getQualityKpis(FILTERS, { ratingsAuthorized: false, now: NOW });
        expect(report.tables.cases).toEqual({ data: [], meta: { page: 1, limit: 10, pages: 0, total: 0 } });
        expect(report.tables.dispatches.data).toEqual([]);
        expect(report.sources).not.toContain('dispatch_ratings');
        const authorized = await build().service.getQualityKpis(FILTERS, { ratingsAuthorized: true, now: NOW });
        expect(authorized.sources).toContain('dispatch_ratings');
    });
    it('a blank «motivo» of the complaint is no filter at all', async () => {
        const { service } = build({ delivered: [{ dispatchId: 1, rescheduled: false }], cases: [caseRow(1, 1)] });
        const report = await service.getQualityKpis({ ...FILTERS, reasonCode: '   ' }, { ratingsAuthorized: true, now: NOW });
        expect(report.filters.reasonCode).toBeNull();
        expect(report.kpis.complaintRate).toMatchObject({ numerator: 1, denominator: 1 });
    });

    it('a status other than delivered leaves claims and ratings in «Sin datos» (no delivered dispatch in the cohort)', async () => {
        const { service, quality } = build({ cohortRows: referenceCohort, starts: referenceStarts, incidents: referenceIncidents });
        const report = await service.getQualityKpis({ ...FILTERS, status: 'incident' }, { ratingsAuthorized: true, now: NOW });
        expect(quality.listDeliveredCohort).toHaveBeenCalledWith(expect.objectContaining({ status: 'incident' }));
        expect(report.kpis.complaintRate).toMatchObject({ available: true, value: null, denominator: 0 });
        expect(report.kpis.ratingAverage).toMatchObject({ available: true, value: null, n: 0 });
    });

    it('a delivery with three events counts once in the rate and three in the events, and an event repeated by the query counts once', async () => {
        const repeated = incident(1);
        const { service } = build({ starts: [start(1), start(2)], incidents: [repeated, { ...repeated }, incident(1), incident(1)] });
        const report = await service.getQualityKpis(FILTERS, { ratingsAuthorized: false, now: NOW });
        expect(report.kpis.incidentRate).toMatchObject({ numerator: 1, denominator: 2, value: 50 });
        expect(report.details.executionIncidents).toMatchObject({ affectedDispatchCount: 1, eventCount: 3 });
        expect(report.tables.dispatches.data.find((d) => d.dispatchId === 1)).toMatchObject({ incidentEventCount: 3, withIncident: true });
    });
});
