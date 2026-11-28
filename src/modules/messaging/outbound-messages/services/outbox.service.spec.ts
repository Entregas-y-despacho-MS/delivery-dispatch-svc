import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildEnvelope, type MessageEnvelope } from '../../../../plugins/messaging/envelope/message-envelope.js';
import { MessageValidator } from '../../../../plugins/messaging/envelope/message-validator.js';
import { InvalidOutboundMessageException } from '../exceptions/index.js';
import { OutboxService } from './outbox.service.js';

const CONTRACTS_DIR = resolve(process.cwd(), 'contracts/messages');
const TOPIC = 'dispatch.shipment.departed';
const validator = MessageValidator.fromDirectory(CONTRACTS_DIR);

/** A valid message built from the `data` of the contract example, so the test follows the real schema. */
const validEnvelope = (): MessageEnvelope => {
    const example = JSON.parse(
        readFileSync(resolve(CONTRACTS_DIR, 'examples', `${TOPIC}.example.json`), 'utf8'),
    ) as MessageEnvelope;
    return buildEnvelope({ type: TOPIC, source: 'dispatch', data: example.data });
};

describe('OutboxService', () => {
    it('writes the envelope in the outbox with the transaction manager it receives', async () => {
        const manager = { query: vi.fn().mockResolvedValue([{ message_id: 'x' }]) };
        const dataSource = { manager: { query: vi.fn() } };
        const service = new OutboxService(dataSource as never, validator);
        const envelope = validEnvelope();

        const queued = await service.enqueue(envelope, { manager: manager as never });

        expect(queued).toBe(true);
        expect(manager.query).toHaveBeenCalledTimes(1);
        expect(dataSource.manager.query).not.toHaveBeenCalled();
        const [sql, params] = manager.query.mock.calls[0];
        expect(sql).toContain('INSERT INTO outbound_messages');
        expect(params[0]).toBe(envelope.messageId);
        expect(params[1]).toBe(TOPIC);
        expect(JSON.parse(params[2])).toEqual(envelope);
    });

    it('returns false when the messageId was already queued', async () => {
        const dataSource = { manager: { query: vi.fn().mockResolvedValue([]) } };
        const service = new OutboxService(dataSource as never, validator);

        await expect(service.enqueue(validEnvelope())).resolves.toBe(false);
    });

    it('writes no correlation for a message that has none', async () => {
        const manager = { query: vi.fn().mockResolvedValue([{ message_id: 'x' }]) };
        const service = new OutboxService({ manager: { query: vi.fn() } } as never, validator);

        await service.enqueue(validEnvelope(), { manager: manager as never });

        const [sql, params] = manager.query.mock.calls[0];
        expect(sql).toContain('ON CONFLICT DO NOTHING');
        expect(params[3]).toBeNull();
        expect(params[4]).toBeNull();
    });

    describe('complaint update correlation (ST-299.2)', () => {
        const UPDATED = 'dispatch.delivery_complaint.updated';
        const updateEnvelope = (patch: Record<string, unknown> = {}): MessageEnvelope => {
            const example = JSON.parse(
                readFileSync(resolve(CONTRACTS_DIR, 'examples', `${UPDATED}.example.json`), 'utf8'),
            ) as MessageEnvelope;
            return buildEnvelope({ type: UPDATED, source: 'dispatch', data: { ...example.data, ...patch } });
        };
        const correlationOf = (envelope: MessageEnvelope) => ({
            crmCaseId: envelope.data['crmCaseId'] as string,
            recordVersion: envelope.data['recordVersion'] as number,
        });

        it('stores the case and the version next to the envelope, in the same statement', async () => {
            const manager = { query: vi.fn().mockResolvedValue([{ message_id: 'x' }]) };
            const service = new OutboxService({ manager: { query: vi.fn() } } as never, validator);
            const envelope = updateEnvelope();

            const queued = await service.enqueue(envelope, { manager: manager as never, correlation: correlationOf(envelope) });

            expect(queued).toBe(true);
            expect(manager.query).toHaveBeenCalledTimes(1);
            const [sql, params] = manager.query.mock.calls[0];
            expect(sql).toContain('crm_case_id, record_version');
            expect(params[3]).toBe(envelope.data['crmCaseId']);
            expect(params[4]).toBe(envelope.data['recordVersion']);
        });

        it('returns false when the (case, version) pair was already queued', async () => {
            const manager = { query: vi.fn().mockResolvedValue([]) };
            const service = new OutboxService({ manager: { query: vi.fn() } } as never, validator);
            const envelope = updateEnvelope();

            await expect(
                service.enqueue(envelope, { manager: manager as never, correlation: correlationOf(envelope) }),
            ).resolves.toBe(false);
        });

        it.each([
            ['a case id that is not the one of the message', { crmCaseId: 'CRM-OTHER', recordVersion: 6 }],
            ['a version that is not the one of the message', { crmCaseId: 'CRM-CASE-2026-000871', recordVersion: 7 }],
        ])('refuses %s and writes nothing', async (_name, correlation) => {
            const manager = { query: vi.fn() };
            const service = new OutboxService({ manager: { query: vi.fn() } } as never, validator);

            await expect(
                service.enqueue(updateEnvelope(), { manager: manager as never, correlation }),
            ).rejects.toThrow(InvalidOutboundMessageException);
            expect(manager.query).not.toHaveBeenCalled();
        });

        it('refuses a blank case id even when the message carries the same one, and writes nothing', async () => {
            const manager = { query: vi.fn() };
            const service = new OutboxService({ manager: { query: vi.fn() } } as never, validator);
            const blank = updateEnvelope({ crmCaseId: '   ' });

            await expect(
                service.enqueue(blank, { manager: manager as never, correlation: { crmCaseId: '   ', recordVersion: 6 } }),
            ).rejects.toThrow(InvalidOutboundMessageException);
            expect(manager.query).not.toHaveBeenCalled();
        });

        it('refuses an update that does not match its schema even with a coherent correlation', async () => {
            const manager = { query: vi.fn() };
            const service = new OutboxService({ manager: { query: vi.fn() } } as never, validator);
            const leaking = updateEnvelope({ customerEmail: 'someone@example.com' });

            await expect(
                service.enqueue(leaking, { manager: manager as never, correlation: correlationOf(leaking) }),
            ).rejects.toThrow(InvalidOutboundMessageException);
            expect(manager.query).not.toHaveBeenCalled();
        });
    });

    it('refuses to queue a message of an incoming topic', async () => {
        const dataSource = { manager: { query: vi.fn() } };
        const service = new OutboxService(dataSource as never, validator);
        const incoming = buildEnvelope({ type: 'inventory.shipment.cancelled', source: 'inventory', data: {} });

        await expect(service.enqueue(incoming)).rejects.toThrow(InvalidOutboundMessageException);
        expect(dataSource.manager.query).not.toHaveBeenCalled();
    });

    it('refuses a message that does not match the schema of its topic and writes nothing', async () => {
        const dataSource = { manager: { query: vi.fn() } };
        const service = new OutboxService(dataSource as never, validator);
        const invalid = buildEnvelope({ type: TOPIC, source: 'dispatch', data: {} });

        await expect(service.enqueue(invalid)).rejects.toThrow(InvalidOutboundMessageException);
        expect(dataSource.manager.query).not.toHaveBeenCalled();
    });
});
