import { describe, expect, it, vi } from 'vitest';
import type { DataSource } from 'typeorm';
import { RMA_CYCLE_ROWS_SQL, RmaReceiptKpiRepository } from './rma-receipt-kpi.repository.js';

// The SQL itself is exercised against a real Postgres by the e2e of ST-387.2; here only the contract with the driver.
describe('RmaReceiptKpiRepository', () => {
    const raw = {
        rma_id: 'RMA-1', pickup_dispatch_id: 9, pickup_status: 'scheduled', approved_at: new Date('2026-11-10T12:00:00Z'), picked_up_at: null,
        receipt_id: 'REC-1', received_at: new Date('2026-11-14T12:00:00Z'), received_result: 'complete', received_status: 'applied',
        receipt_corrected: null, crm_case_id: null, cancelled_at: null, cancellation_source: null,
    };

    it('passes the filters in order with NULL for the missing ones', async () => {
        const query = vi.fn().mockResolvedValue([]);
        const repository = new RmaReceiptKpiRepository({ query } as unknown as DataSource);
        await repository.findCycles({ from: '2026-11-01', to: '2026-11-30' });
        expect(query).toHaveBeenCalledWith(RMA_CYCLE_ROWS_SQL, ['2026-11-01', '2026-11-30', null, null, null]);
        await repository.findCycles({ from: '2026-11-01', to: '2026-11-30', warehouseId: 2, zoneId: 3, status: 'incident' });
        expect(query).toHaveBeenLastCalledWith(RMA_CYCLE_ROWS_SQL, ['2026-11-01', '2026-11-30', 2, 3, 'incident']);
    });

    it('maps the columns and keeps a missing fact as null, never as a guess', async () => {
        const repository = new RmaReceiptKpiRepository({ query: vi.fn().mockResolvedValue([raw]) } as unknown as DataSource);
        const [row] = await repository.findCycles({ from: '2026-11-01', to: '2026-11-30' });
        expect(row).toMatchObject({ rmaId: 'RMA-1', approvedAt: raw.approved_at, receivedAt: raw.received_at, receivedStatus: 'applied', crmCaseId: null, cancelledAt: null });
    });

    it('places a received RMA by its receipt and an unreceived one by its approval', () => {
        expect(RMA_CYCLE_ROWS_SQL).toContain('COALESCE(c.received_at, c.approved_at)');
    });
});
