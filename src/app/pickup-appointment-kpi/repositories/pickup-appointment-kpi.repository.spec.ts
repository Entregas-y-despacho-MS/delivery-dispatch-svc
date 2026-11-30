import { describe, expect, it, vi } from 'vitest';
import type { DataSource } from 'typeorm';
import { PICKUP_APPOINTMENT_ROWS_SQL, PickupAppointmentKpiRepository } from './pickup-appointment-kpi.repository.js';

// The SQL itself is exercised against a real Postgres by the e2e of ST-387.2; here only the contract with the driver:
// parameter order, NULL for a missing filter and the mapping of the columns.
describe('PickupAppointmentKpiRepository', () => {
    const raw = {
        dispatch_id: 7, status: 'scheduled', purchase_order_ref: 'PO-7', supplier_id: 'SUP-1', supplier_name: 'Acme', destination_warehouse_id: 2,
        window_start: new Date('2026-11-18T14:00:00Z'), window_end: new Date('2026-11-18T16:00:00Z'), window_source: 'rescheduled',
        appointment_count: 2, has_reconstructed_versions: false, replaced_after_expiry: true,
        picked_up_at: null, cancelled_at: null, excluded_by_cancellation: false,
    };

    it('passes the filters in order with NULL for the missing ones', async () => {
        const query = vi.fn().mockResolvedValue([]);
        const repository = new PickupAppointmentKpiRepository({ query } as unknown as DataSource);
        await repository.findAppointments({ from: '2026-11-01', to: '2026-11-30' });
        expect(query).toHaveBeenCalledWith(PICKUP_APPOINTMENT_ROWS_SQL, ['2026-11-01', '2026-11-30', null, null, null, null]);
        await repository.findAppointments({ from: '2026-11-01', to: '2026-11-30', supplierId: 'S', warehouseId: 2, zoneId: 3, status: 'incident' });
        expect(query).toHaveBeenLastCalledWith(PICKUP_APPOINTMENT_ROWS_SQL, ['2026-11-01', '2026-11-30', 'S', 2, 3, 'incident']);
    });

    it('maps the columns to the facts of the appointment', async () => {
        const repository = new PickupAppointmentKpiRepository({ query: vi.fn().mockResolvedValue([raw]) } as unknown as DataSource);
        const [row] = await repository.findAppointments({ from: '2026-11-01', to: '2026-11-30' });
        expect(row).toMatchObject({
            dispatchId: 7, status: 'scheduled', purchaseOrderRef: 'PO-7', supplierId: 'SUP-1', windowEnd: raw.window_end,
            windowSource: 'rescheduled', replacedAfterExpiry: true, pickedUpAt: null, excludedByCancellation: false,
        });
    });

    it('reads the measured appointment, never the window in force of the dispatch', () => {
        expect(PICKUP_APPOINTMENT_ROWS_SQL).toContain('supplier_pickup_measured_appointments');
        expect(PICKUP_APPOINTMENT_ROWS_SQL).not.toContain('scheduled_window_end');
    });
});
