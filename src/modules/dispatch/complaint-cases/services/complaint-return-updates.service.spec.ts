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

    it('waits for the case by default and, only when asked, fails at once if someone holds it (NOWAIT)', async () => {
        const waiting = setup();
        const nowait = setup();

        await waiting.service.lockCaseOfPickup(waiting.manager as never, 913);
        await nowait.service.lockCaseOfPickup(nowait.manager as never, 913, { nowait: true });

        expect((waiting.manager.query.mock.calls[0] as unknown as [string])[0]).not.toContain('NOWAIT');
        expect((nowait.manager.query.mock.calls[0] as unknown as [string])[0]).toMatch(/FOR UPDATE OF c NOWAIT$/);
    });

    it("only looks at a case whose authorization is still approved, so a cancelled one reports nothing", async () => {
        const { service, manager } = setup();

        await service.lockCaseOfPickup(manager as never, 913);

        expect((manager.query.mock.calls[0] as unknown as [string])[0]).toContain("c.authorization_status IN ('approved', 'cancel_pending')");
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
        expect(sql).toContain("c.authorization_status IN ('approved', 'cancel_pending')");
        expect(params).toEqual(['RMA-2026-000341']);
    });

    it('answers null when no approved case has that RMA', async () => {
        const { service, manager } = setup([]);

        await expect(service.lockCaseOfRma(manager as never, 'RMA-X')).resolves.toBeNull();
    });
});

describe('ComplaintReturnUpdatesService.lockCasesOfBatchPickups', () => {
    it('locks the cases of the pickups of the batch in the order of their ids and answers them by pickup', async () => {
        const { service, manager } = setup([
            { ...ROW, pickup_dispatch_id: 913 },
            { ...ROW, complaint_id: 58, crm_case_id: 'CRM-2', rma_id: 'RMA-2', pickup_dispatch_id: 914 },
        ]);

        const cases = await service.lockCasesOfBatchPickups(manager as never, 12);

        expect([...cases.keys()]).toEqual([913, 914]);
        expect(cases.get(913)).toEqual(RETURN_CASE);
        expect(cases.get(914)).toMatchObject({ complaintId: 58, crmCaseId: 'CRM-2', rmaId: 'RMA-2' });
        const [sql, params] = manager.query.mock.calls[0] as unknown as [string, unknown[]];
        expect(sql).toContain('FOR UPDATE OF c');
        expect(sql).toContain('ORDER BY c.delivery_complaint_case_id');
        expect(sql).toContain("c.authorization_status IN ('approved', 'cancel_pending')");
        expect(params).toEqual([12, 'warehouse_return_pickup']);
    });

    it('answers an empty map for a batch without pickups of a complaint', async () => {
        const { service, manager } = setup([]);

        expect((await service.lockCasesOfBatchPickups(manager as never, 12)).size).toBe(0);
    });
});

describe('ComplaintReturnUpdatesService.pickupFailureReason', () => {
    it.each([
        ['INC-CUST-ABSENT', 'INC_CUST_ABSENT'],
        ['inc-addr-invalid', 'INC_ADDR_INVALID'],
        ['ALREADY_OK', 'ALREADY_OK'],
    ])('turns the code of the latest incident %s into %s', async (code, expected) => {
        const { service, manager } = setup([{ code }]);

        await expect(service.pickupFailureReason(manager as never, 913)).resolves.toBe(expected);

        const [sql, params] = manager.query.mock.calls[0] as unknown as [string, unknown[]];
        expect(sql).toContain('ORDER BY i.created_at DESC');
        expect(sql).toContain('LIMIT 1');
        expect(params).toEqual([913]);
    });

    it.each([
        ['no incident yet', []],
        ['a code that is too short for the contract', [{ code: 'Z' }]],
        ['a code that starts with a digit', [{ code: '1-ABSENT' }]],
        ['a code with characters the contract does not allow', [{ code: 'INC.ABSENT' }]],
        ['a code longer than the contract allows', [{ code: `INC-${'A'.repeat(40)}` }]],
    ])('answers the generic reason for %s', async (_name, rows) => {
        const { service, manager } = setup(rows);

        await expect(service.pickupFailureReason(manager as never, 913)).resolves.toBe('PICKUP_NOT_COLLECTED');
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
