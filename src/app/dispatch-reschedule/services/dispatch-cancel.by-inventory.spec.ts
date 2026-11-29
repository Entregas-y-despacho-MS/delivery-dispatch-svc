import { describe, expect, it, vi } from 'vitest';
import { DispatchTypeNotSupportedException } from '../exceptions/index.js';
import { DispatchCancelService } from './dispatch-cancel.service.js';

const NOW = new Date('2026-11-29T16:00:00.000Z');
const input = { rmaId: 'RMA-1', reasonCode: 'CUSTOMER_WITHDREW', occurredAt: NOW, recordVersion: 3, cancellationRequestId: null };
const batchOf = (status: string) => ({ id: 9, status, version: 3, stops: [] });
const EXIT = { batchId: 9, batchStatusBefore: 'provisional', batchStatusAfter: 'provisional', batchVersion: 4, dispatchVersion: 3, cancelled: false, closed: false, shiftedDispatchIds: [] };

function build(opts: { status: string; type?: string; batch?: ReturnType<typeof batchOf> | null }) {
    const query = vi.fn().mockResolvedValue([[{ version: 4, updated_at: NOW }], 1]);
    const manager = { query };
    const dispatch = { id: 5, status: opts.status, type: opts.type ?? 'warehouse_return_pickup', version: 2 };
    const locks = { lock: vi.fn().mockResolvedValue({ dispatch, batch: opts.batch ?? null }) };
    const dispatchEvents = { create: vi.fn().mockResolvedValue(undefined) };
    const orderEvents = { recordForDispatch: vi.fn() };
    const batchExit = { leave: vi.fn().mockResolvedValue(EXIT) };
    const closing = { closeIfComplete: vi.fn().mockResolvedValue(false) };
    const returnPickups = { publishStatus: vi.fn().mockResolvedValue(1) };
    const service = new DispatchCancelService({} as never, locks as never, {} as never, dispatchEvents as never, closing as never, batchExit as never, {} as never, orderEvents as never, returnPickups as never);
    return { service, manager: manager as never, query, locks, dispatchEvents, orderEvents, batchExit, closing, returnPickups };
}
const updated = (query: ReturnType<typeof build>['query']) => query.mock.calls.filter(([sql]) => String(sql).includes('UPDATE dispatches'));

describe('DispatchCancelService.cancelByInventory (ST-308.4)', () => {
    it.each(['pickup_scheduled', 'address_review', 'incident', 'not_delivered'])('cancels a %s stop that is in no batch, with no actor and no 409', async (status) => {
        const { service, manager, batchExit, dispatchEvents, returnPickups, orderEvents } = build({ status });

        const outcome = await service.cancelByInventory(manager, 5, input);

        expect(outcome).toEqual({ kind: 'cancelled', dispatchId: 5, previousStatus: status, version: 4 });
        expect(batchExit.leave).not.toHaveBeenCalled();
        expect(dispatchEvents.create).toHaveBeenCalledWith(
            expect.objectContaining({ eventType: 'cancelled_from_rma', actorType: 'system', metadata: expect.objectContaining({ source: 'inventory', rmaId: 'RMA-1', previousStatus: status, reasonCode: 'CUSTOMER_WITHDREW', recordVersion: 3 }) }),
            expect.anything(),
        );
        expect(returnPickups.publishStatus).toHaveBeenCalledWith(manager, { pickupDispatchId: 5, status: 'cancelled', changedAt: NOW, reasonCode: 'CUSTOMER_WITHDREW' });
        expect(orderEvents.recordForDispatch).toHaveBeenCalledWith(5, expect.objectContaining({ newStatus: 'cancelled', previousStatus: status }), expect.anything());
    });

    it.each(['pickup_scheduled', 'in_planning'])('a %s stop in a provisional batch leaves the batch first, as the system', async (status) => {
        const { service, manager, batchExit, closing, locks } = build({ status, batch: batchOf('provisional') });
        const order: string[] = [];
        locks.lock.mockImplementation(async () => { order.push('lock'); return { dispatch: { id: 5, status, type: 'warehouse_return_pickup', version: 2 }, batch: batchOf('provisional') }; });
        batchExit.leave.mockImplementation(async () => { order.push('leave'); return EXIT; });

        const outcome = await service.cancelByInventory(manager, 5, input);

        expect(outcome).toMatchObject({ kind: 'cancelled', previousStatus: status });
        expect(order).toEqual(['lock', 'leave']);
        expect(batchExit.leave).toHaveBeenCalledWith(manager, batchOf('provisional'), 5, expect.objectContaining({ actorUserId: null, metadata: expect.objectContaining({ cause: 'inventory_cancelled' }) }));
        expect(closing.closeIfComplete).not.toHaveBeenCalled(); // the exit already evaluated the closing
    });

    it.each(['provisional', 'pending_final_review', 'confirmed'])('an assigned stop in a %s batch (it has not left) is cancelled and leaves the batch', async (batchStatus) => {
        const { service, manager, batchExit } = build({ status: 'assigned', batch: batchOf(batchStatus) });

        const outcome = await service.cancelByInventory(manager, 5, input);

        expect(outcome).toMatchObject({ kind: 'cancelled', previousStatus: 'assigned' });
        expect(batchExit.leave).toHaveBeenCalledOnce();
    });

    it.each(['assigned', 'out_for_delivery', 'incident', 'not_delivered'])('a %s stop in a batch already on the street, not collected yet, is cancelled and STAYS linked to its batch, which is closed if nothing is left', async (status) => {
        const { service, manager, batchExit, closing, query, returnPickups } = build({ status, batch: batchOf('in_execution') });
        closing.closeIfComplete.mockResolvedValue(true);

        const outcome = await service.cancelByInventory(manager, 5, input);

        expect(outcome).toEqual({ kind: 'cancelled', dispatchId: 5, previousStatus: status, version: 4 });
        expect(batchExit.leave).not.toHaveBeenCalled();
        expect(updated(query)).toHaveLength(1);
        expect(returnPickups.publishStatus).toHaveBeenCalledOnce();
        expect(closing.closeIfComplete).toHaveBeenCalledWith(manager, 9, { dispatchId: 5, dispatchStatus: 'cancelled', cause: 'dispatch_cancelled_by_inventory' });
    });

    it('the history keeps the batch a stop that stays in a route on the street belongs to', async () => {
        const { service, manager, dispatchEvents, orderEvents } = build({ status: 'assigned', batch: batchOf('in_execution') });

        await service.cancelByInventory(manager, 5, input);

        expect(dispatchEvents.create).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ routeBatchId: 9 }) }), expect.anything());
        expect(orderEvents.recordForDispatch).toHaveBeenCalledWith(5, expect.objectContaining({ routeBatchId: 9 }), expect.anything());
    });

    it.each(['in_transit', 'picked_up_in_transit', 'returned_to_warehouse', 'delivered', 'returned'])('a %s stop (the driver is at the door, or already collected, or it is over) is not touched: the coordinator is alerted', async (status) => {
        const { service, manager, query, returnPickups, batchExit, closing } = build({ status, batch: batchOf('in_execution') });

        const outcome = await service.cancelByInventory(manager, 5, input);

        expect(outcome).toEqual({ kind: 'attention_required', dispatchId: 5, status });
        expect(updated(query)).toHaveLength(0);
        expect(returnPickups.publishStatus).not.toHaveBeenCalled();
        expect(batchExit.leave).not.toHaveBeenCalled();
        expect(closing.closeIfComplete).not.toHaveBeenCalled();
    });

    it('a stop that is already cancelled stays as it is, with nothing written or published', async () => {
        const { service, manager, query, returnPickups, dispatchEvents } = build({ status: 'cancelled' });

        expect(await service.cancelByInventory(manager, 5, input)).toEqual({ kind: 'already_cancelled', dispatchId: 5 });

        expect(updated(query)).toHaveLength(0);
        expect(returnPickups.publishStatus).not.toHaveBeenCalled();
        expect(dispatchEvents.create).not.toHaveBeenCalled();
    });

    it('refuses a dispatch that is not a return pickup', async () => {
        const { service, manager, query } = build({ status: 'pickup_scheduled', type: 'delivery' });

        await expect(service.cancelByInventory(manager, 5, input)).rejects.toBeInstanceOf(DispatchTypeNotSupportedException);

        expect(updated(query)).toHaveLength(0);
    });

    it.each([
        ['in the future', new Date(Date.now() + 5 * 3600_000)],
        ['more than 30 days old', new Date(Date.now() - 45 * 24 * 3600_000)],
    ])('a cancelledAt %s closes the dispatch and stamps the message with now, but the audit event keeps the real one', async (_name, instant) => {
        const { service, manager, query, returnPickups, dispatchEvents, orderEvents } = build({ status: 'pickup_scheduled' });
        const before = Date.now();

        await service.cancelByInventory(manager, 5, { ...input, occurredAt: instant });

        const closedAt = updated(query)[0][1]![2] as Date;
        expect(closedAt.getTime()).toBeGreaterThanOrEqual(before);
        expect(closedAt.getTime()).toBeLessThanOrEqual(Date.now());
        expect(returnPickups.publishStatus).toHaveBeenCalledWith(manager, expect.objectContaining({ changedAt: closedAt }));
        // The reporting views read the instant Inventory sent: a late or reprocessed message must not get a false date.
        expect(dispatchEvents.create).toHaveBeenCalledWith(
            expect.objectContaining({ occurredAt: instant, metadata: expect.objectContaining({ cancelledAt: instant.toISOString() }) }),
            expect.anything(),
        );
        expect(orderEvents.recordForDispatch).toHaveBeenCalledWith(5, expect.objectContaining({ occurredAt: instant }), expect.anything());
    });

    it('a plausible cancelledAt (the one of Inventory) is kept as it came everywhere', async () => {
        const { service, manager, query, returnPickups } = build({ status: 'pickup_scheduled' });
        const instant = new Date(Date.now() - 3600_000);

        await service.cancelByInventory(manager, 5, { ...input, occurredAt: instant });

        expect(updated(query)[0][1]![2]).toEqual(instant);
        expect(returnPickups.publishStatus).toHaveBeenCalledWith(manager, expect.objectContaining({ changedAt: instant }));
    });

    it('tells Inventory in the same transaction, before the UPDATE', async () => {
        const { service, manager, query, returnPickups } = build({ status: 'pickup_scheduled' });
        const order: string[] = [];
        returnPickups.publishStatus.mockImplementation(async () => { order.push('publish'); return 1; });
        query.mockImplementation(async (sql: string) => { if (String(sql).includes('UPDATE dispatches')) order.push('update'); return [[{ version: 4, updated_at: NOW }], 1]; });

        await service.cancelByInventory(manager, 5, input);

        expect(order).toEqual(['publish', 'update']);
        expect(updated(query)[0][1]).toEqual([5, 'cancelled', NOW]);
    });
});
