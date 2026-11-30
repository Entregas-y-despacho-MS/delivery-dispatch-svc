import { describe, expect, it, vi } from 'vitest';
import { PICKUP_APPOINTMENT_KPI_CODE, PickupAppointmentKpiService } from './pickup-appointment-kpi.service.js';
import type { PickupAppointmentRow } from '../repositories/pickup-appointment-kpi.repository.js';

const NOW = new Date('2026-11-25T12:00:00Z');
const row = (dispatchId: number, overrides: Partial<PickupAppointmentRow> = {}): PickupAppointmentRow => ({
    dispatchId, status: 'delivered', purchaseOrderRef: 'PO', supplierId: 'S', supplierName: 'Acme', destinationWarehouseId: 1,
    windowStart: new Date('2026-11-20T14:00:00Z'), windowEnd: new Date('2026-11-20T18:00:00Z'), windowSource: 'scheduled', appointmentCount: 1,
    hasReconstructedVersions: false, replacedAfterExpiry: false, pickedUpAt: new Date('2026-11-20T17:00:00Z'), cancelledAt: null, excludedByCancellation: false, ...overrides,
});

const build = (rows: PickupAppointmentRow[]) => {
    const repository = { findAppointments: vi.fn().mockResolvedValue(rows) };
    const evaluation = { status: 'on_target', ruleVersionId: 12 };
    const rules = { evaluate: vi.fn().mockResolvedValue(evaluation) };
    return { service: new PickupAppointmentKpiService(repository as never, rules as never), repository, rules, evaluation };
};
const params = { from: '2026-11-01', to: '2026-11-30', page: 1, limit: 10 };

describe('PickupAppointmentKpiService', () => {
    it('judges the value with the rule of the last day of the period, capped at today for a running period', async () => {
        const { service, rules } = build([row(1)]);
        await service.getReport({ ...params, to: '2026-11-20' }, NOW);
        expect(rules.evaluate).toHaveBeenLastCalledWith(PICKUP_APPOINTMENT_KPI_CODE, { date: '2026-11-20', value: 100, sample: 1, unavailableReason: undefined });
        await service.getReport(params, NOW);
        expect(rules.evaluate).toHaveBeenLastCalledWith(PICKUP_APPOINTMENT_KPI_CODE, expect.objectContaining({ date: '2026-11-25' }));
    });

    it('returns value, formula, basis, counts, rule version and the paged detail', async () => {
        const { service } = build([row(1), row(2, { pickedUpAt: new Date('2026-11-20T19:00:00Z') })]);
        const report = await service.getReport(params, NOW);
        expect(report).toMatchObject({
            kpiCode: 'pickup_appointment_compliance', dateBasis: 'window_end', value: 50, numerator: 1, denominator: 2, n: 2, unavailableReason: null,
            filtered: false, ruleVersionId: 12, asOf: NOW.toISOString(), period: { from: '2026-11-01', to: '2026-11-30' },
            meta: { page: 1, limit: 10, total: 2, pages: 1 },
        });
        expect(report.counts).toMatchObject({ onTime: 1, late: 1 });
        expect(report.data[0]).toMatchObject({ category: 'late', delayMinutes: 60, windowEnd: '2026-11-20T18:00:00.000Z' });
    });

    it('does not judge a filtered cohort against the rule', async () => {
        const { service, rules } = build([row(1)]);
        const report = await service.getReport({ ...params, supplierId: 'S' }, NOW);
        expect(rules.evaluate).not.toHaveBeenCalled();
        expect(report).toMatchObject({ filtered: true, evaluation: null, ruleVersionId: null });
    });

    it('N/D keeps its cause and goes to the rule as the unavailable reason', async () => {
        const { service, rules } = build([]);
        const report = await service.getReport(params, NOW);
        expect(report).toMatchObject({ value: null, unavailableReason: 'empty_cohort' });
        expect(rules.evaluate).toHaveBeenCalledWith(PICKUP_APPOINTMENT_KPI_CODE, expect.objectContaining({ value: undefined, sample: 0, unavailableReason: 'empty_cohort' }));
    });

    it('rejects a range that is inverted or too large before reading anything', async () => {
        const { service, repository } = build([]);
        await expect(service.getReport({ ...params, from: '2026-12-01', to: '2026-11-01' }, NOW)).rejects.toBeDefined();
        await expect(service.getReport({ ...params, from: '2025-01-01', to: '2026-11-01' }, NOW)).rejects.toBeDefined();
        expect(repository.findAppointments).not.toHaveBeenCalled();
    });
});
