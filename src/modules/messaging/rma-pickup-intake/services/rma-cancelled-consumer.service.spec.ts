import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MessageEnvelope } from '../../../../plugins/messaging/envelope/message-envelope.js';
import type { MessageHandler } from '../../../../plugins/messaging/message-bus.port.js';
import { RejectedMessageException } from '../../../../plugins/messaging/exceptions/rejected-message.exception.js';
import { DISPATCH_STATUS_CHANGED_EVENT } from '../../../../app/dispatch-status/dispatch-status-changed.event.js';
import { INVENTORY_RETURN_CANCELLED_TOPIC, RmaCancelledConsumer } from './rma-cancelled-consumer.service.js';

const RMA_ID = 'RMA-2026-000042';
const data = { rmaId: RMA_ID, recordVersion: 3, cancelledAt: '2026-11-28T16:00:00Z', reasonCode: 'CUSTOMER_WITHDREW' };
const envelope: MessageEnvelope = {
    messageId: '0199f8c0-0000-7000-8000-000000000004', type: INVENTORY_RETURN_CANCELLED_TOPIC, source: 'inventory',
    schemaVersion: 1, occurredAt: '2026-11-28T16:00:00Z', data,
};

describe('RmaCancelledConsumer (ST-308.3)', () => {
    let handler: MessageHandler | undefined;
    const bus = { subscribe: vi.fn(async (_topic: string, h: MessageHandler) => void (handler = h)) };
    const transaction = {
        process: vi.fn(async (_envelope: MessageEnvelope, _key: string, handle: (options: object) => Promise<void>) => {
            await handle({ manager: {} });
            return 'receipt-committed' as const;
        }),
    };
    const syncStates = { find: vi.fn(), save: vi.fn().mockResolvedValue(undefined) };
    const pickups = { cancelFromRma: vi.fn() };
    const events = { emit: vi.fn() };
    const authorizations = { correlateCancellation: vi.fn(), recordCancellation: vi.fn() };
    const complaint = { complaintId: 7, authorizationStatus: 'approved' };

    beforeEach(async () => {
        vi.clearAllMocks();
        handler = undefined;
        syncStates.find.mockResolvedValue({ rmaId: RMA_ID, lastRecordVersion: 2 });
        pickups.cancelFromRma.mockResolvedValue({ kind: 'cancelled', dispatchId: 10, previousStatus: 'pickup_scheduled', version: 4 });
        authorizations.correlateCancellation.mockResolvedValue(complaint);
        authorizations.recordCancellation.mockResolvedValue(undefined);
        await new RmaCancelledConsumer(bus as never, transaction as never, syncStates as never, pickups as never, events as never, authorizations as never).onModuleInit();
    });

    it('subscribes to the cancellation topic', () => {
        expect(bus.subscribe).toHaveBeenCalledWith('inventory.return.cancelled', expect.any(Function));
    });

    it('cancels the stop, records it on the case, advances the shared version and tells the board', async () => {
        await handler!(envelope);

        expect(transaction.process).toHaveBeenCalledWith(envelope, RMA_ID, expect.any(Function));
        expect(authorizations.correlateCancellation).toHaveBeenCalledWith(data, { manager: {} });
        expect(pickups.cancelFromRma).toHaveBeenCalledWith(data, { manager: {} });
        expect(authorizations.recordCancellation).toHaveBeenCalledWith(complaint, data, 10, { manager: {} });
        expect(syncStates.save).toHaveBeenCalledWith({ rmaId: RMA_ID, lastRecordVersion: 3 }, { manager: {} });
        expect(events.emit).toHaveBeenCalledWith(
            DISPATCH_STATUS_CHANGED_EVENT,
            expect.objectContaining({ dispatchId: 10, status: 'cancelled', previousStatus: 'pickup_scheduled', version: 4 }),
        );
        // The case is written in the same unit of work, before the version is advanced.
        const order = [authorizations.correlateCancellation, pickups.cancelFromRma, authorizations.recordCancellation, syncStates.save].map((fn) => fn.mock.invocationCallOrder[0]);
        expect(order).toEqual([...order].sort((a, b) => a - b));
    });

    it.each([2, 1])('a cancellation whose version (%i) is not newer than the stored one (2) changes nothing', async (recordVersion) => {
        await handler!({ ...envelope, data: { ...data, recordVersion } });

        expect(authorizations.correlateCancellation).not.toHaveBeenCalled();
        expect(pickups.cancelFromRma).not.toHaveBeenCalled();
        expect(syncStates.save).not.toHaveBeenCalled();
        expect(events.emit).not.toHaveBeenCalled();
    });

    it('an RMA without a case still cancels its stop, with nothing to record on a case', async () => {
        authorizations.correlateCancellation.mockResolvedValue(null);

        await handler!(envelope);

        expect(pickups.cancelFromRma).toHaveBeenCalled();
        expect(authorizations.recordCancellation).not.toHaveBeenCalled();
    });

    it('a stop the coordinator must look at: Inventory still cancelled the RMA, so the case ends cancelled; the stop is left and the coordinators are alerted on the web', async () => {
        pickups.cancelFromRma.mockResolvedValue({ kind: 'attention_required', dispatchId: 10, status: 'assigned' });

        await handler!(envelope);

        expect(authorizations.recordCancellation).toHaveBeenCalledWith(complaint, data, 10, { manager: {} });
        expect(events.emit).toHaveBeenCalledTimes(1);
        expect(events.emit).toHaveBeenCalledWith('dispatch.change_requires_attention', {
            dispatchId: 10, source: 'inventory', changeType: 'order_cancelled', receivedAt: data.cancelledAt,
        });
        expect(syncStates.save).toHaveBeenCalledWith({ rmaId: RMA_ID, lastRecordVersion: 3 }, { manager: {} });
    });

    it('a failing listener of the alert does not turn the committed message into a retry', async () => {
        pickups.cancelFromRma.mockResolvedValue({ kind: 'attention_required', dispatchId: 10, status: 'assigned' });
        events.emit.mockImplementation(() => {
            throw new Error('socket down');
        });

        await expect(handler!(envelope)).resolves.toBe('receipt-committed');
    });

    it('a stop the coordinator had already cancelled: Inventory\'s confirmation is still recorded on the case, with nothing to announce on the board', async () => {
        pickups.cancelFromRma.mockResolvedValue({ kind: 'already_cancelled', dispatchId: 10 });

        await handler!(envelope);

        expect(authorizations.recordCancellation).toHaveBeenCalledWith(complaint, data, 10, { manager: {} });
        expect(events.emit).not.toHaveBeenCalled();
        expect(syncStates.save).toHaveBeenCalledWith({ rmaId: RMA_ID, lastRecordVersion: 3 }, { manager: {} });
    });

    it('does nothing for a repeated messageId', async () => {
        transaction.process.mockResolvedValueOnce('duplicate' as never);

        await handler!(envelope);

        expect(pickups.cancelFromRma).not.toHaveBeenCalled();
        expect(events.emit).not.toHaveBeenCalled();
    });

    it.each(['correlateCancellation', 'cancelFromRma'] as const)('a rejection from %s writes nothing more and goes to the dead-letter', async (step) => {
        const rejection = new RejectedMessageException([{ path: '/data/rmaId', keyword: 'unknownRma', message: 'No pickup.' }], 'unknown_rma');
        (step === 'cancelFromRma' ? pickups : authorizations)[step].mockRejectedValue(rejection);

        await expect(handler!(envelope)).rejects.toBe(rejection);

        expect(authorizations.recordCancellation).not.toHaveBeenCalled();
        expect(syncStates.save).not.toHaveBeenCalled();
        expect(events.emit).not.toHaveBeenCalled();
    });
});
