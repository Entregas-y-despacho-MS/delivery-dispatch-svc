import { describe, expect, it, vi } from 'vitest';
import { ComplaintReturnUpdatesService, type ReturnCase } from './complaint-return-updates.service.js';

const ROW = { complaint_id: 57, crm_case_id: 'CRM-CASE-2026-000871', case_version: 3, dispatch_id: 482, rma_id: 'RMA-2026-000341' };
const RETURN_CASE: ReturnCase = { complaintId: 57, crmCaseId: 'CRM-CASE-2026-000871', caseVersion: 3, dispatchId: 482, rmaId: 'RMA-2026-000341' };
const CHANGED_AT = new Date('2026-11-29T14:20:00.000Z');

function setup(rows: unknown[] = [ROW]) {
    const manager = { query: vi.fn(async () => rows) };
    const updates = { record: vi.fn(async (..._args: unknown[]) => ({ messageId: 'msg', recordVersion: 4 })) };
    return { service: new ComplaintReturnUpdatesService(updates as never), manager, updates };
}

describe('ComplaintReturnUpdatesService.lockCaseOfPickup', () => {
    it('locks and returns the case of the RMA the pickup belongs to', async () => {
        const { service, manager } = setup();

        await expect(service.lockCaseOfPickup(manager as never, 913)).resolves.toEqual(RETURN_CASE);

        const [sql, params] = manager.query.mock.calls[0] as unknown as [string, unknown[]];
        expect(sql).toContain('FOR UPDATE OF c');
        expect(sql).toContain('p.source_order_ref = c.rma_id');
        expect(params).toEqual([913, 'warehouse_return_pickup']);
    });

    it("only looks at a case whose authorization is still approved, so a cancelled one reports nothing", async () => {
        const { service, manager } = setup();

        await service.lockCaseOfPickup(manager as never, 913);

        expect((manager.query.mock.calls[0] as unknown as [string])[0]).toContain("c.authorization_status = 'approved'");
    });

    it('answers null for a pickup that does not come from a complaint', async () => {
        const { service, manager } = setup([]);

        await expect(service.lockCaseOfPickup(manager as never, 913)).resolves.toBeNull();
    });
});

describe('ComplaintReturnUpdatesService.lockCaseOfRma', () => {
    it('locks and returns the approved case of an RMA', async () => {
        const { service, manager } = setup();

        await expect(service.lockCaseOfRma(manager as never, 'RMA-2026-000341')).resolves.toEqual(RETURN_CASE);

        const [sql, params] = manager.query.mock.calls[0] as unknown as [string, unknown[]];
        expect(sql).toContain('FOR UPDATE OF c');
        expect(sql).toContain("c.authorization_status = 'approved'");
        expect(params).toEqual(['RMA-2026-000341']);
    });

    it('answers null when no approved case has that RMA', async () => {
        const { service, manager } = setup([]);

        await expect(service.lockCaseOfRma(manager as never, 'RMA-X')).resolves.toBeNull();
    });
});

describe('ComplaintReturnUpdatesService.notify', () => {
    it('queues the update of the case with the RMA, in the transaction it receives', async () => {
        const { service, manager, updates } = setup();

        const queued = await service.notify(manager as never, RETURN_CASE, 'picked_up', CHANGED_AT, { pickupDispatchId: 913 });

        expect(queued).toEqual({ messageId: 'msg', recordVersion: 4 });
        expect(updates.record).toHaveBeenCalledWith(
            manager,
            { complaintId: 57, crmCaseId: 'CRM-CASE-2026-000871', caseVersion: 3, dispatchId: 482 },
            'picked_up',
            CHANGED_AT,
            { rmaId: 'RMA-2026-000341', pickupDispatchId: 913 },
        );
    });

    it('carries the receipt and the reason code it is given, and never lets them override the RMA of the case', async () => {
        const { service, manager, updates } = setup();

        await service.notify(manager as never, RETURN_CASE, 'receipt_with_differences', CHANGED_AT, { receiptId: 'REC-1', pickupDispatchId: 913 });
        await service.notify(manager as never, RETURN_CASE, 'pickup_failed', CHANGED_AT, { pickupDispatchId: 913, reasonCode: 'CUSTOMER_ABSENT' });

        expect(updates.record.mock.calls[0][4]).toEqual({ rmaId: 'RMA-2026-000341', receiptId: 'REC-1', pickupDispatchId: 913 });
        expect(updates.record.mock.calls[1][4]).toEqual({ rmaId: 'RMA-2026-000341', pickupDispatchId: 913, reasonCode: 'CUSTOMER_ABSENT' });
    });

    it('works without references (a planned pickup that only has the RMA)', async () => {
        const { service, manager, updates } = setup();

        await service.notify(manager as never, RETURN_CASE, 'pickup_planned', CHANGED_AT);

        expect(updates.record.mock.calls[0][4]).toEqual({ rmaId: 'RMA-2026-000341' });
    });

    it('lets the failure of the outbox reach the caller, so the change is not committed without its notice', async () => {
        const { service, manager, updates } = setup();
        updates.record.mockRejectedValueOnce(new Error('outbox down'));

        await expect(service.notify(manager as never, RETURN_CASE, 'picked_up', CHANGED_AT)).rejects.toThrow('outbox down');
    });
});
