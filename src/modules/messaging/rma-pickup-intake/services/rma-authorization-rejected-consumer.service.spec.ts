import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MessageEnvelope } from '../../../../plugins/messaging/envelope/message-envelope.js';
import type { MessageHandler } from '../../../../plugins/messaging/message-bus.port.js';
import { RejectedMessageException } from '../../../../plugins/messaging/exceptions/rejected-message.exception.js';
import { INVENTORY_RETURN_AUTHORIZATION_REJECTED_TOPIC, RmaAuthorizationRejectedConsumer } from './rma-authorization-rejected-consumer.service.js';

const AUTH_ID = '0199f8c0-0000-7000-8000-0000000000aa';
const data = { authorizationRequestId: AUTH_ID, decision: 'rejected', decidedAt: '2026-11-28T15:00:00Z', reasonCode: 'NO_STOCK', recordVersion: 1 };
const envelope: MessageEnvelope = {
    messageId: '0199f8c0-0000-7000-8000-000000000003', type: INVENTORY_RETURN_AUTHORIZATION_REJECTED_TOPIC, source: 'inventory',
    schemaVersion: 1, occurredAt: '2026-11-28T15:00:00Z', data,
};

describe('RmaAuthorizationRejectedConsumer (ST-308.3)', () => {
    let handler: MessageHandler | undefined;
    const bus = { subscribe: vi.fn(async (_topic: string, h: MessageHandler) => void (handler = h)) };
    const transaction = {
        process: vi.fn(async (_envelope: MessageEnvelope, _key: string, handle: (options: object) => Promise<void>) => {
            await handle({ manager: {} });
            return 'receipt-committed' as const;
        }),
    };
    const authorizations = { recordRejection: vi.fn() };

    beforeEach(async () => {
        vi.clearAllMocks();
        handler = undefined;
        authorizations.recordRejection.mockResolvedValue('recorded');
        await new RmaAuthorizationRejectedConsumer(bus as never, transaction as never, authorizations as never).onModuleInit();
    });

    it('subscribes to the rejection topic', () => {
        expect(bus.subscribe).toHaveBeenCalledWith('inventory.return.authorization_rejected', expect.any(Function));
    });

    it('records the rejection inside the inbound transaction, serialized by the authorization request', async () => {
        await handler!(envelope);

        expect(transaction.process).toHaveBeenCalledWith(envelope, AUTH_ID, expect.any(Function));
        expect(authorizations.recordRejection).toHaveBeenCalledWith(data, { manager: {} });
    });

    it('does nothing for a repeated messageId', async () => {
        transaction.process.mockResolvedValueOnce('duplicate' as never);

        await handler!(envelope);

        expect(authorizations.recordRejection).not.toHaveBeenCalled();
    });

    it('propagates a business rejection so the message goes to the dead-letter', async () => {
        const rejection = new RejectedMessageException([{ path: '/data/authorizationRequestId', keyword: 'unknownAuthorization', message: 'Unknown.' }], 'unknown_authorization');
        authorizations.recordRejection.mockRejectedValue(rejection);

        await expect(handler!(envelope)).rejects.toBe(rejection);
    });
});
