import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { MessageValidator } from '../../../../plugins/messaging/envelope/message-validator.js';
import { InvalidOutboundMessageException } from '../../../messaging/outbound-messages/exceptions/index.js';
import { OutboxService } from '../../../messaging/outbound-messages/services/outbox.service.js';
import { ComplaintCaseNotFoundException, ComplaintUpdateNotQueuedException } from '../exceptions/index.js';
import {
    COMPLAINT_UPDATED_TOPIC,
    type ComplaintPublicStatus,
    type ComplaintUpdateExtras,
} from '../utils/complaint-update-message.js';
import { ComplaintUpdateOutboxService } from './complaint-update-outbox.service.js';

const validator = MessageValidator.fromDirectory(resolve(process.cwd(), 'contracts/messages'));

const COMPLAINT = { complaintId: 57, crmCaseId: 'CRM-CASE-2026-000871', caseVersion: 3, dispatchId: 482 };
const CHANGED_AT = new Date('2026-11-28T14:20:00.000Z');

/** A manager that answers the counter `UPDATE` with `version` (null = no such case) and the outbox `INSERT` with `inserted`. */
function setup(version: number | null = 1, inserted = true) {
    const inserts: unknown[][] = [];
    const manager = {
        query: vi.fn(async (sql: string, args: unknown[] = []) => {
            if (sql.trimStart().startsWith('UPDATE delivery_complaint_cases')) {
                return [version === null ? [] : [{ outbound_record_version: version }], version === null ? 0 : 1];
            }
            if (sql.includes('INSERT INTO outbound_messages')) {
                inserts.push(args);
                return inserted ? [{ message_id: args[0] }] : [];
            }
            throw new Error(`unexpected SQL: ${sql}`);
        }),
    };
    // The real outbox service, so every message is checked against the real schema of the topic.
    const outbox = new OutboxService({ manager: { query: vi.fn() } } as never, validator);
    return { service: new ComplaintUpdateOutboxService(outbox), manager, inserts };
}

const payloadOf = (insert: unknown[]) => JSON.parse(insert[2] as string) as { type: string; data: Record<string, unknown> };

const STATUSES: [ComplaintPublicStatus, ComplaintUpdateExtras][] = [
    ['under_investigation', {}],
    ['no_return_required', {}],
    ['not_confirmed', {}],
    ['authorization_pending', {}],
    ['authorization_approved', { rmaId: 'RMA-2026-000341' }],
    ['authorization_rejected', { reasonCode: 'NOT_COVERED' }],
    ['pickup_planned', { rmaId: 'RMA-2026-000341', pickupDispatchId: 913 }],
    ['picked_up', { rmaId: 'RMA-2026-000341', pickupDispatchId: 913 }],
    ['pickup_failed', { rmaId: 'RMA-2026-000341', pickupDispatchId: 913, reasonCode: 'CUSTOMER_ABSENT' }],
    ['pickup_cancelled', { rmaId: 'RMA-2026-000341', pickupDispatchId: 913, reasonCode: 'CANCELLED_BY_INVENTORY' }],
    ['receipt_complete', { rmaId: 'RMA-2026-000341', receiptId: 'REC-2026-000118' }],
    ['receipt_with_differences', { rmaId: 'RMA-2026-000341', pickupDispatchId: 913, receiptId: 'REC-2026-000118' }],
    ['receipt_rejected', { rmaId: 'RMA-2026-000341', receiptId: 'REC-2026-000118' }],
];

describe('ComplaintUpdateOutboxService.record', () => {
    it.each(STATUSES)('queues a valid %s update', async (status, extras) => {
        const { service, manager, inserts } = setup(4);

        const result = await service.record(manager as never, COMPLAINT, status, CHANGED_AT, extras);

        expect(result.recordVersion).toBe(4);
        expect(inserts).toHaveLength(1);
        const message = payloadOf(inserts[0]);
        expect(message.type).toBe(COMPLAINT_UPDATED_TOPIC);
        expect(message.data).toMatchObject({ ...COMPLAINT, recordVersion: 4, status, changedAt: '2026-11-28T14:20:00.000Z', ...extras });
    });

    it('raises the counter of the case with one UPDATE and writes the version into the message and the outbox columns', async () => {
        const { service, manager, inserts } = setup(7);

        const queued = await service.record(manager as never, COMPLAINT, 'no_return_required', CHANGED_AT);

        const [updateSql, updateArgs] = manager.query.mock.calls[0];
        expect(updateSql).toContain('outbound_record_version = outbound_record_version + 1');
        expect(updateSql).toContain('RETURNING outbound_record_version');
        expect(updateArgs).toEqual([COMPLAINT.complaintId]);
        expect(queued.recordVersion).toBe(7);
        expect(queued.messageId).toBe(inserts[0][0]);
        expect(payloadOf(inserts[0]).data['recordVersion']).toBe(7);
        expect(inserts[0][3]).toBe(COMPLAINT.crmCaseId);
        expect(inserts[0][4]).toBe(7);
    });

    it('uses only the manager it receives, so the update commits or rolls back with the change of the case', async () => {
        const dataSourceQuery = vi.fn();
        const outbox = new OutboxService({ manager: { query: dataSourceQuery } } as never, validator);
        const service = new ComplaintUpdateOutboxService(outbox);
        const { manager } = setup(1);

        await service.record(manager as never, COMPLAINT, 'under_investigation', CHANGED_AT);

        expect(dataSourceQuery).not.toHaveBeenCalled();
        expect(manager.query).toHaveBeenCalledTimes(2);
    });

    it('leaves out the references that are not given instead of sending null', async () => {
        const { service, manager, inserts } = setup(1);

        await service.record(manager as never, COMPLAINT, 'authorization_approved', CHANGED_AT, { rmaId: 'RMA-1', pickupDispatchId: undefined });

        const data = payloadOf(inserts[0]).data;
        expect(data['rmaId']).toBe('RMA-1');
        expect(Object.keys(data)).not.toContain('pickupDispatchId');
    });

    it.each<[string, ComplaintPublicStatus, ComplaintUpdateExtras]>([
        ['an RMA before the authorization', 'no_return_required', { rmaId: 'RMA-1' }],
        ['a reason code on a status that has none', 'under_investigation', { reasonCode: 'NOT_COVERED' }],
        ['a rejection without its reason code', 'authorization_rejected', {}],
        ['a receipt without its id', 'receipt_complete', { rmaId: 'RMA-1' }],
    ])('refuses %s', async (_name, status, extras) => {
        const { service, manager, inserts } = setup(1);

        await expect(service.record(manager as never, COMPLAINT, status, CHANGED_AT, extras)).rejects.toThrow(InvalidOutboundMessageException);
        expect(inserts).toHaveLength(0);
    });

    it('fails when the case does not exist and queues nothing', async () => {
        const { service, manager, inserts } = setup(null);

        await expect(service.record(manager as never, COMPLAINT, 'under_investigation', CHANGED_AT)).rejects.toThrow(ComplaintCaseNotFoundException);
        expect(inserts).toHaveLength(0);
    });

    it('fails instead of dropping the update when that version was already queued', async () => {
        const { service, manager } = setup(2, false);

        await expect(service.record(manager as never, COMPLAINT, 'under_investigation', CHANGED_AT)).rejects.toThrow(ComplaintUpdateNotQueuedException);
    });
});
