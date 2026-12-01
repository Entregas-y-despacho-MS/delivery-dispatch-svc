import { describe, expect, it, vi } from 'vitest';
import { KpiEventCounters } from './kpi-event-counters.service.js';

const WINDOW = { from: '2026-11-24', to: '2026-11-30' };

function build(queries: unknown[][] = [], pickups: { findAppointments: ReturnType<typeof vi.fn> } = { findAppointments: vi.fn() }) {
    const dataSource = { query: vi.fn() };
    for (const answer of queries) dataSource.query.mockResolvedValueOnce(answer);
    return { dataSource, pickups, counters: new KpiEventCounters(dataSource as never, pickups as never) };
}

describe('KpiEventCounters', () => {
    it('has a counter for the indicators whose event exists and none for the others', () => {
        const { counters } = build();
        for (const code of ['execution_incident_rate', 'vehicle_breakdown_rate', 'pickup_appointment_compliance']) expect(counters.for(code)).not.toBeNull();
        for (const code of ['delivery_promise_compliance', 'route_cutoff_coverage', 'driver_attributable_delay_rate', 'rma_receipt_median_days', 'nope']) expect(counters.for(code)).toBeNull();
    });

    it('counts the valid incidents of the window and the zone with Bolivia days (the facts of execution, not every incident)', async () => {
        const { dataSource, counters } = build([[{ present: true }], [{ total: 4 }]]);
        await expect(counters.for('execution_incident_rate')!.count(WINDOW, 8)).resolves.toBe(4);
        const [sql, params] = dataSource.query.mock.calls[1]!;
        expect(sql).toContain('dispatch_incident_facts');
        expect(sql).not.toContain('FROM dispatch_incidents');
        expect(sql).toContain('f.occurred_at');
        expect(sql).toContain('America/La_Paz');
        expect(params).toEqual(['2026-11-24', '2026-11-30', 8]);
    });

    it('counts zero, without querying the events, while the table of incident facts does not exist yet', async () => {
        const { dataSource, counters } = build([[{ present: false }]]);
        await expect(counters.for('execution_incident_rate')!.count(WINDOW, null)).resolves.toBe(0);
        expect(dataSource.query).toHaveBeenCalledTimes(1);
    });

    it('counts only mechanical breakdowns that were not voided', async () => {
        const { dataSource, counters } = build([[{ present: true }], [{ total: 2 }]]);
        await expect(counters.for('vehicle_breakdown_rate')!.count(WINDOW, null)).resolves.toBe(2);
        const sql = dataSource.query.mock.calls[1]![0] as string;
        expect(sql).toContain(`classification = 'mechanical_breakdown'`);
        expect(sql).toContain('voided_at IS NULL');
    });

    it('counts zero, without querying the events, while the table of failures does not exist yet', async () => {
        const { dataSource, counters } = build([[{ present: false }]]);
        await expect(counters.for('vehicle_breakdown_rate')!.count(WINDOW, null)).resolves.toBe(0);
        expect(dataSource.query).toHaveBeenCalledTimes(1);
    });

    it('counts the breaches of the pickup indicator with the new classification, and has no zone', async () => {
        const end = new Date('2026-11-20T18:00:00Z');
        const base = { status: 'scheduled', windowStart: end, windowEnd: end, pickedUpAt: null, cancelledAt: null, excludedByCancellation: false };
        const rows = [
            { ...base, dispatchId: 1, status: 'delivered', pickedUpAt: new Date('2026-11-20T17:00:00Z') },
            { ...base, dispatchId: 2, status: 'delivered', pickedUpAt: new Date('2026-11-20T19:00:00Z') },
            { ...base, dispatchId: 3, status: 'incident' },
            { ...base, dispatchId: 4 },
            { ...base, dispatchId: 5, status: 'cancelled', cancelledAt: new Date('2026-11-22T10:00:00Z') },
            { ...base, dispatchId: 6, status: 'cancelled', cancelledAt: end, excludedByCancellation: true },
            { ...base, dispatchId: 7, windowEnd: new Date('2999-01-01T00:00:00Z') },
        ];
        const pickups = { findAppointments: vi.fn().mockResolvedValue(rows) };
        const { counters } = build([], pickups);
        const counter = counters.for('pickup_appointment_compliance')!;
        expect(counter.supportsZone).toBe(false);
        // late (2) + failed (3) + pending overdue (4) + cancelled after expiry (5); on time, excluded and future are not events.
        await expect(counter.count(WINDOW, null)).resolves.toBe(4);
        expect(pickups.findAppointments).toHaveBeenCalledWith({ from: '2026-11-24', to: '2026-11-30' });
    });
});
