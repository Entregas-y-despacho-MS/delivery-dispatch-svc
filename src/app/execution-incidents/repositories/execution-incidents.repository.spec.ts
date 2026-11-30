import { describe, expect, it, vi } from 'vitest';
import { ExecutionIncidentsRepository } from './execution-incidents.repository.js';

function build(rows: unknown[] = []) {
    const dataSource = { query: vi.fn().mockResolvedValue(rows) };
    return { repository: new ExecutionIncidentsRepository(dataSource as any), query: dataSource.query };
}

const range = { from: '2026-11-01', to: '2026-11-30' };

describe('ExecutionIncidentsRepository', () => {
    it('reads the starts by the start of the execution, in whole Bolivia days, with zone, status and reschedule filters', async () => {
        const { repository, query } = build([{ dispatch_id: 4, status: 'delivered', rescheduled: true }, { dispatch_id: 7, status: 'incident', rescheduled: false }]);
        expect(await repository.listStarts({ ...range, zoneId: 3, status: 'delivered', rescheduled: true })).toEqual([
            { dispatchId: 4, status: 'delivered', rescheduled: true }, { dispatchId: 7, status: 'incident', rescheduled: false },
        ]);
        const [sql, params] = query.mock.calls[0];
        expect(sql).toContain('FROM dispatch_execution_starts s');
        expect(sql).toContain('s.execution_started_at >=');
        expect(sql).toContain('s.execution_started_at <');
        expect(sql).toContain('IS DISTINCT FROM');
        expect(params).toEqual(['2026-11-01', '2026-11-30', 3, 'delivered', true]);
    });

    it('sends NULL for every filter that was not given', async () => {
        const { repository, query } = build();
        await repository.listIncidents(range);
        expect(query.mock.calls[0][1]).toEqual(['2026-11-01', '2026-11-30', null, null, null, null, null, null, null]);
    });

    it('narrows the incidents by cause, severity, attempt and reason, but only through the cohort of the starts', async () => {
        const { repository, query } = build();
        await repository.listIncidents({ ...range, zoneId: 2, causalClass: 'vehicle', severity: 'high', countsAsAttempt: false, incidentReasonId: 7 });
        const [sql, params] = query.mock.calls[0];
        expect(sql).toContain('JOIN dispatch_execution_incidents i ON i.dispatch_id = s.dispatch_id');
        expect(sql).toContain('i.causal_class = $6::text');
        expect(sql).toContain('i.counts_as_attempt = $8::boolean');
        expect(sql).toContain('di.incident_reason_id = $9::int');
        expect(params).toEqual(['2026-11-01', '2026-11-30', 2, null, null, 'vehicle', 'high', false, 7]);
    });

    it('maps the incident rows (dates as Date, the vehicle flag as a boolean)', async () => {
        const occurred = new Date('2026-11-10T14:00:00Z');
        const started = new Date('2026-11-10T13:00:00Z');
        const { repository } = build([{
            dispatch_incident_id: 'abc', dispatch_id: 9, occurred_at: occurred, execution_started_at: started, reason_code: 'INC-X', causal_class: 'vehicle',
            confirmed_by_vehicle_failure: true, severity: 'high', counts_as_attempt: false, reconstructed: false,
        }]);
        expect(await repository.listIncidents(range)).toEqual([{
            dispatchIncidentId: 'abc', dispatchId: 9, occurredAt: occurred, executionStartedAt: started, reasonCode: 'INC-X', causalClass: 'vehicle',
            confirmedByVehicleFailure: true, severity: 'high', countsAsAttempt: false, reconstructed: false,
        }]);
    });

    it('counts the deliveries that left but have no start event, never inferring a start', async () => {
        const { repository, query } = build([{ total: '3' }]);
        expect(await repository.countWithoutStartEvent({ ...range, zoneId: 1 })).toBe(3);
        const [sql, params] = query.mock.calls[0];
        expect(sql).toContain('NOT EXISTS (SELECT 1 FROM dispatch_execution_starts');
        expect(sql).toContain("'in_transit'");
        expect(params).toEqual(['2026-11-01', '2026-11-30', 1]);
    });
});
