import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MessageEnvelope } from '../../../../plugins/messaging/envelope/message-envelope.js';
import type { MessageHandler } from '../../../../plugins/messaging/message-bus.port.js';
import { RejectedMessageException } from '../../../../plugins/messaging/exceptions/rejected-message.exception.js';
import { DISPATCH_STATUS_CHANGED_EVENT } from '../../../../app/dispatch-status/dispatch-status-changed.event.js';
import { INVENTORY_RETURN_REQUESTED_TOPIC, RmaPickupConsumer } from './rma-pickup-consumer.service.js';

const RMA_ID = 'RMA-2026-000042';
const AUTH_ID = '0199f8c0-0000-7000-8000-0000000000aa';
const requested = {
    rmaId: RMA_ID,
    recordVersion: 1,
    updatedAt: '2026-11-03T14:00:00Z',
    approvedAt: '2026-11-03T13:00:00Z',
    warehouseId: 'WH-LPZ-01',
    contact: { name: 'Cliente Uno', phone: '77712345' },
    pickupAddress: { line: 'Av. Siempre Viva 123', location: { latitude: -17.78, longitude: -63.18 } },
    returnReason: 'Producto defectuoso',
};

function envelope(data: Record<string, unknown>, messageId = '0199f8c0-0000-7000-8000-000000000002', schemaVersion = 1): MessageEnvelope {
    return { messageId, type: INVENTORY_RETURN_REQUESTED_TOPIC, source: 'inventory', schemaVersion, occurredAt: '2026-11-03T14:00:00Z', data };
}

describe('RmaPickupConsumer', () => {
    let handler: MessageHandler | undefined;
    const bus = {
        subscribe: vi.fn(async (_topic: string, h: MessageHandler) => {
            handler = h;
        }),
    };
    const transaction = {
        process: vi.fn(async (_envelope: MessageEnvelope, _id: string, handle: (options: object) => Promise<void>) => {
            await handle({ manager: {} });
            return 'receipt-committed' as const;
        }),
    };
    const syncStates = { find: vi.fn(), save: vi.fn().mockResolvedValue(undefined) };
    const pickups = { applyFromRma: vi.fn() };
    const events = { emit: vi.fn() };
    const authorizations = { correlateApproval: vi.fn(), recordApproval: vi.fn() };
    const complaint = { complaintId: 7, rmaId: null, authorizationStatus: null };
    let consumer: RmaPickupConsumer;

    const send = async (data: Record<string, unknown>, messageId?: string, schemaVersion = 1) => {
        expect(handler).toBeDefined();
        return await handler!(envelope(data, messageId, schemaVersion));
    };

    beforeEach(async () => {
        vi.clearAllMocks();
        handler = undefined;
        syncStates.find.mockResolvedValue(null);
        pickups.applyFromRma.mockResolvedValue({ kind: 'created', dispatchId: 10, status: 'pickup_scheduled' });
        authorizations.correlateApproval.mockResolvedValue(null);
        authorizations.recordApproval.mockResolvedValue(undefined);
        transaction.process.mockImplementation(async (_envelope, _id, handle) => {
            await handle({ manager: {} });
            return 'receipt-committed';
        });
        consumer = new RmaPickupConsumer(bus as never, transaction as never, syncStates as never, pickups as never, events as never, authorizations as never);
        await consumer.onModuleInit();
    });

    it('subscribes to the RMA topic', () => {
        expect(bus.subscribe).toHaveBeenCalledWith(INVENTORY_RETURN_REQUESTED_TOPIC, expect.any(Function));
    });

    it('creates the pickup order, saves the sync state and notifies coordinators', async () => {
        await send(requested);

        expect(transaction.process).toHaveBeenCalledWith(expect.objectContaining({ type: INVENTORY_RETURN_REQUESTED_TOPIC }), RMA_ID, expect.any(Function));
        expect(pickups.applyFromRma).toHaveBeenCalledWith(requested, { manager: {} });
        expect(syncStates.save).toHaveBeenCalledWith({ rmaId: RMA_ID, lastRecordVersion: 1 }, { manager: {} });
        expect(events.emit).toHaveBeenCalledWith(
            DISPATCH_STATUS_CHANGED_EVENT,
            expect.objectContaining({ dispatchId: 10, status: 'pickup_scheduled', previousStatus: 'pickup_scheduled' }),
        );
    });

    it('ignores a message whose recordVersion is not newer than the one already stored', async () => {
        syncStates.find.mockResolvedValue({ rmaId: RMA_ID, lastRecordVersion: 1 });

        await send({ ...requested, recordVersion: 1 });

        expect(authorizations.correlateApproval).not.toHaveBeenCalled();
        expect(pickups.applyFromRma).not.toHaveBeenCalled();
        expect(syncStates.save).not.toHaveBeenCalled();
        expect(events.emit).not.toHaveBeenCalled();
    });

    it('does not notify coordinators for a repeated messageId', async () => {
        transaction.process.mockResolvedValue('duplicate' as never);

        await send(requested);

        expect(pickups.applyFromRma).not.toHaveBeenCalled();
        expect(events.emit).not.toHaveBeenCalled();
    });

    it('propagates the rejection of an unknown warehouse without saving the sync state', async () => {
        const rejection = new RejectedMessageException([{ path: '/data/warehouseId', keyword: 'unknownWarehouse', message: 'Unknown warehouse.' }], 'unknown_warehouse');
        pickups.applyFromRma.mockRejectedValue(rejection);

        await expect(send(requested)).rejects.toBe(rejection);

        expect(syncStates.save).not.toHaveBeenCalled();
        expect(events.emit).not.toHaveBeenCalled();
    });

    describe('ST-308.3: versioned update and correlation', () => {
        const v2 = { ...requested, authorizationRequestId: AUTH_ID };

        it('correlates a version 2 message with its case and records the approval with the pickup it created', async () => {
            authorizations.correlateApproval.mockResolvedValue(complaint);

            await send(v2, undefined, 2);

            expect(authorizations.correlateApproval).toHaveBeenCalledWith(2, v2, { manager: {} });
            expect(authorizations.recordApproval).toHaveBeenCalledWith(complaint, v2, 10, { manager: {} });
            // The case is written in the same unit of work as the pickup, before the sync state is advanced.
            const order = [authorizations.correlateApproval, pickups.applyFromRma, authorizations.recordApproval, syncStates.save].map((fn) => fn.mock.invocationCallOrder[0]);
            expect(order).toEqual([...order].sort((a, b) => a - b));
        });

        it('does not record an approval for a message without a case (legacy flow)', async () => {
            await send(requested);

            expect(authorizations.recordApproval).not.toHaveBeenCalled();
            expect(pickups.applyFromRma).toHaveBeenCalled();
        });

        it('a rejected correlation writes nothing: no pickup, no approval, no sync state, no event', async () => {
            const rejection = new RejectedMessageException([{ path: '/data/authorizationRequestId', keyword: 'unknownAuthorization', message: 'Unknown.' }], 'unknown_authorization');
            authorizations.correlateApproval.mockRejectedValue(rejection);

            await expect(send(v2, undefined, 2)).rejects.toBe(rejection);

            expect(pickups.applyFromRma).not.toHaveBeenCalled();
            expect(authorizations.recordApproval).not.toHaveBeenCalled();
            expect(syncStates.save).not.toHaveBeenCalled();
            expect(events.emit).not.toHaveBeenCalled();
        });

        it('an update that changes the status tells the board with the previous status and the planning version', async () => {
            syncStates.find.mockResolvedValue({ rmaId: RMA_ID, lastRecordVersion: 1 });
            pickups.applyFromRma.mockResolvedValue({ kind: 'updated', dispatchId: 10, status: 'address_review', previousStatus: 'pickup_scheduled', version: 4 });

            await send({ ...v2, recordVersion: 2 }, undefined, 2);

            expect(syncStates.save).toHaveBeenCalledWith({ rmaId: RMA_ID, lastRecordVersion: 2 }, { manager: {} });
            expect(events.emit).toHaveBeenCalledWith(
                DISPATCH_STATUS_CHANGED_EVENT,
                expect.objectContaining({ dispatchId: 10, status: 'address_review', previousStatus: 'pickup_scheduled', version: 4 }),
            );
        });

        it('an update of a stop already planned or on its way tells the coordinators on the web, after the commit, and stores the version', async () => {
            syncStates.find.mockResolvedValue({ rmaId: RMA_ID, lastRecordVersion: 1 });
            authorizations.correlateApproval.mockResolvedValue(complaint);
            pickups.applyFromRma.mockResolvedValue({ kind: 'attention_required', dispatchId: 10, status: 'assigned' });

            await send({ ...v2, recordVersion: 2 }, undefined, 2);

            expect(events.emit).toHaveBeenCalledTimes(1);
            expect(events.emit).toHaveBeenCalledWith('dispatch.change_requires_attention', {
                dispatchId: 10, source: 'inventory', changeType: 'order_changed', receivedAt: requested.updatedAt,
            });
            expect(syncStates.save).toHaveBeenCalledWith({ rmaId: RMA_ID, lastRecordVersion: 2 }, { manager: {} });
            expect(authorizations.recordApproval).toHaveBeenCalled(); // correlation is unaffected: only the stop is left as it is
        });

        it('a failing listener of the alert does not turn the committed message into a retry', async () => {
            syncStates.find.mockResolvedValue({ rmaId: RMA_ID, lastRecordVersion: 1 });
            pickups.applyFromRma.mockResolvedValue({ kind: 'attention_required', dispatchId: 10, status: 'assigned' });
            events.emit.mockImplementation(() => {
                throw new Error('socket down');
            });

            await expect(send({ ...v2, recordVersion: 2 }, undefined, 2)).resolves.toBe('receipt-committed');
        });

        it('a rejected message sends no alert', async () => {
            authorizations.correlateApproval.mockRejectedValue(
                new RejectedMessageException([{ path: '/data/rmaId', keyword: 'ambiguousCorrelation', message: 'Ambiguous.' }], 'ambiguous_correlation'),
            );

            await expect(send(v2, undefined, 2)).rejects.toBeInstanceOf(RejectedMessageException);

            expect(events.emit).not.toHaveBeenCalled();
        });

        it.each([
            ['an update that keeps the status', { kind: 'updated', dispatchId: 10, status: 'pickup_scheduled', previousStatus: 'pickup_scheduled', version: 0 }],
            ['a cancelled stop', { kind: 'ignored_cancelled', dispatchId: 10, status: 'cancelled' }],
            ['a stop in a route that the version leaves as it is', { kind: 'unchanged', dispatchId: 10, status: 'assigned' }],
        ])('%s emits no status change, but the version is still stored', async (_name, outcome) => {
            syncStates.find.mockResolvedValue({ rmaId: RMA_ID, lastRecordVersion: 1 });
            pickups.applyFromRma.mockResolvedValue(outcome);

            await send({ ...requested, recordVersion: 2 });

            expect(events.emit).not.toHaveBeenCalled();
            expect(syncStates.save).toHaveBeenCalledWith({ rmaId: RMA_ID, lastRecordVersion: 2 }, { manager: {} });
        });
    });
});
