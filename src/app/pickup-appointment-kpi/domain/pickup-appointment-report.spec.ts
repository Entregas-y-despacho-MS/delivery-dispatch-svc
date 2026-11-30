import { describe, expect, it } from 'vitest';
import type { PickupAppointmentRow } from '../repositories/pickup-appointment-kpi.repository.js';
import { PickupAppointmentCategory as C } from './appointment-cohort.js';
import { buildPickupAppointmentReport } from './pickup-appointment-report.js';

const NOW = new Date('2026-11-25T12:00:00Z');
const at = (iso: string) => new Date(iso);

const row = (dispatchId: number, overrides: Partial<PickupAppointmentRow> = {}): PickupAppointmentRow => ({
    dispatchId, status: 'scheduled', purchaseOrderRef: `PO-${dispatchId}`, supplierId: 'SUP-1', supplierName: 'Acme', destinationWarehouseId: 1,
    windowStart: at('2026-11-20T14:00:00Z'), windowEnd: at('2026-11-20T18:00:00Z'), windowSource: 'scheduled', appointmentCount: 1,
    hasReconstructedVersions: false, replacedAfterExpiry: false, pickedUpAt: null, cancelledAt: null, excludedByCancellation: false, ...overrides,
});

const options = { page: 1, limit: 10 };

describe('buildPickupAppointmentReport', () => {
    const rows = [
        row(1, { pickedUpAt: at('2026-11-20T17:00:00Z'), status: 'delivered' }),
        row(2, { pickedUpAt: at('2026-11-20T19:00:00Z'), status: 'delivered' }),
        row(3, { status: 'incident' }),
        row(4),
        row(5, { windowEnd: at('2026-11-30T18:00:00Z') }),
        row(6, { status: 'cancelled', cancelledAt: at('2026-11-20T10:00:00Z'), excludedByCancellation: true }),
        row(7, { status: 'cancelled', cancelledAt: at('2026-11-22T10:00:00Z') }),
    ];

    it('counts every appointment in one category and computes the rate from the same classification', () => {
        const report = buildPickupAppointmentReport(rows, NOW, options);
        expect(report.counts).toMatchObject({ [C.ON_TIME]: 1, [C.LATE]: 1, [C.FAILED]: 1, [C.PENDING_OVERDUE]: 1, [C.NOT_DUE]: 1, [C.CANCELLED_BEFORE_EXPIRY]: 1, [C.CANCELLED_AFTER_EXPIRY]: 1 });
        expect(Object.values(report.counts).reduce((a, b) => a + b, 0)).toBe(rows.length);
        expect(report.metrics).toMatchObject({ numerator: 1, denominator: 5, n: 5, percentage: 20 });
    });

    it('lists the breaches first, the most overdue first inside a category, and reports the delay in minutes', () => {
        const { items } = buildPickupAppointmentReport(rows, NOW, options).detail;
        expect(items.map((i) => i.category)).toEqual([C.FAILED, C.PENDING_OVERDUE, C.CANCELLED_AFTER_EXPIRY, C.LATE, C.ON_TIME, C.CANCELLED_BEFORE_EXPIRY, C.NOT_DUE]);
        expect(items.find((i) => i.dispatchId === 2)?.delayMinutes).toBe(60);
        expect(items.find((i) => i.dispatchId === 4)?.delayMinutes).toBe(Math.round((NOW.getTime() - at('2026-11-20T18:00:00Z').getTime()) / 60_000));
        expect(items.find((i) => i.dispatchId === 1)?.delayMinutes).toBeNull();
    });

    it('the category filter and the paging only shape the detail, never the rate or the counts', () => {
        const all = buildPickupAppointmentReport(rows, NOW, options);
        const late = buildPickupAppointmentReport(rows, NOW, { ...options, category: C.LATE });
        expect(late.detail).toMatchObject({ total: 1 });
        expect(late.metrics).toEqual(all.metrics);
        expect(late.counts).toEqual(all.counts);
        const second = buildPickupAppointmentReport(rows, NOW, { page: 2, limit: 3 });
        expect(second.detail.total).toBe(7);
        expect(second.detail.items).toHaveLength(3);
    });

    it('an empty period is N/D, not 0, and has an empty detail', () => {
        const report = buildPickupAppointmentReport([], NOW, options);
        expect(report.metrics).toMatchObject({ percentage: null, unavailableReason: 'empty_cohort' });
        expect(report.detail).toEqual({ items: [], total: 0 });
    });
});
