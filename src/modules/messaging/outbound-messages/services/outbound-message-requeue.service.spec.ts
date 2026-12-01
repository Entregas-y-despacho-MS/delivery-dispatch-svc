import { describe, expect, it, vi } from 'vitest';
import { OutboundMessageNotFailedException, OutboundMessageNotFoundException } from '../exceptions/index.js';
import { OutboundMessageRequeueService } from './outbound-message-requeue.service.js';

const MESSAGE_ID = '019aa5d0-1001-7c10-8a11-4b2c9d3e5f01';
const REQUEUED_AT = new Date('2026-11-29T15:20:00.000Z');

const failedRow = (overrides: Record<string, unknown> = {}) => ({
    message_id: MESSAGE_ID, type: 'dispatch.delivery_complaint.updated', status: 'failed', attempts: 51, last_error: '5 NOT_FOUND: topic does not exist', ...overrides,
});

function setup(row: Record<string, unknown> | null = failedRow()) {
    const manager = {
        query: vi.fn(async (sql: string) => {
            if (sql.includes('FOR UPDATE')) return row ? [row] : [];
            if (sql.trimStart().startsWith('UPDATE outbound_messages')) return [[{ requeued_at: REQUEUED_AT }], 1];
            throw new Error(`unexpected SQL: ${sql}`);
        }),
    };
    const dataSource = { transaction: vi.fn(async (work: (m: unknown) => Promise<unknown>) => await work(manager)) };
    return { service: new OutboundMessageRequeueService(dataSource as never), manager, dataSource };
}

const updates = (manager: { query: ReturnType<typeof vi.fn> }) => manager.query.mock.calls.filter(([sql]) => String(sql).trimStart().startsWith('UPDATE'));

describe('OutboundMessageRequeueService.requeue', () => {
    it('puts a failed message back to pending, due now and with its attempts at 0, and answers what it was', async () => {
        const { service, manager } = setup();

        const result = await service.requeue(MESSAGE_ID);

        expect(result).toEqual({
            messageId: MESSAGE_ID, type: 'dispatch.delivery_complaint.updated', status: 'pending', previousAttempts: 51,
            lastError: '5 NOT_FOUND: topic does not exist', requeuedAt: REQUEUED_AT,
        });
        const [[sql, params]] = updates(manager) as unknown as [[string, unknown[]]];
        expect(sql).toContain("status = 'pending'");
        expect(sql).toContain('attempts = 0');
        expect(sql).toContain('next_attempt_at = NOW()');
        expect(params).toEqual([MESSAGE_ID]);
    });

    it('does not touch what must stay: the id, the payload, the creation date and the reason of the last failure', async () => {
        const { service, manager } = setup();

        await service.requeue(MESSAGE_ID);

        const [[sql]] = updates(manager) as unknown as [[string]];
        const assignments = sql.slice(sql.indexOf('SET'), sql.indexOf('WHERE'));
        for (const column of ['message_id', 'payload', 'created_at', 'last_error', 'type']) expect(assignments).not.toContain(column);
    });

    it('reads and changes the message in one transaction, with the row locked, so two requeues are serialized', async () => {
        const { service, manager, dataSource } = setup();

        await service.requeue(MESSAGE_ID);

        expect(dataSource.transaction).toHaveBeenCalledTimes(1);
        const [[selectSql]] = manager.query.mock.calls as unknown as [[string]];
        expect(selectSql).toContain('FOR UPDATE');
        expect(selectSql).toContain('WHERE message_id = $1');
    });

    it('answers 404 for a message that does not exist and changes nothing', async () => {
        const { service, manager } = setup(null);

        await expect(service.requeue(MESSAGE_ID)).rejects.toBeInstanceOf(OutboundMessageNotFoundException);
        expect(updates(manager)).toHaveLength(0);
    });

    it.each(['pending', 'sent'])('refuses a %s message (409) and changes nothing', async (status) => {
        const { service, manager } = setup(failedRow({ status }));

        await expect(service.requeue(MESSAGE_ID)).rejects.toBeInstanceOf(OutboundMessageNotFailedException);
        await expect(service.requeue(MESSAGE_ID)).rejects.toMatchObject({ response: { error: 'OUTBOUND_MESSAGE_NOT_FAILED', message: expect.stringContaining(status) } });
        expect(updates(manager)).toHaveLength(0);
    });

    it('keeps the history of a message that never recorded a reason', async () => {
        const { service } = setup(failedRow({ last_error: null }));

        await expect(service.requeue(MESSAGE_ID)).resolves.toMatchObject({ lastError: null });
    });
});

describe('OutboundMessageRequeueService.requeueBatch', () => {
    const second = '019aa5d0-1002-7c10-8a11-4b2c9d3e5f02';

    function setupBatch(picked: Record<string, unknown>[], remaining = 0) {
        const manager = {
            query: vi.fn(async (sql: string) => {
                if (sql.includes('FOR UPDATE SKIP LOCKED')) return picked;
                if (sql.trimStart().startsWith('UPDATE outbound_messages')) return [[{ requeued_at: REQUEUED_AT }], picked.length];
                if (sql.includes('COUNT(*)')) return [{ remaining: String(remaining) }];
                throw new Error(`unexpected SQL: ${sql}`);
            }),
        };
        const dataSource = { transaction: vi.fn(async (work: (m: unknown) => Promise<unknown>) => await work(manager)) };
        return { service: new OutboundMessageRequeueService(dataSource as never), manager, dataSource };
    }

    it('requeues the picked messages in one statement, oldest first, and answers what each one was', async () => {
        const { service, manager, dataSource } = setupBatch([failedRow(), failedRow({ message_id: second, attempts: 3, last_error: null })], 5);

        const result = await service.requeueBatch({ type: 'dispatch.delivery_complaint.updated', limit: 2 });

        expect(result).toEqual({
            requeued: 2, remaining: 5, requeuedAt: REQUEUED_AT,
            messages: [
                { messageId: MESSAGE_ID, type: 'dispatch.delivery_complaint.updated', previousAttempts: 51, lastError: '5 NOT_FOUND: topic does not exist' },
                { messageId: second, type: 'dispatch.delivery_complaint.updated', previousAttempts: 3, lastError: null },
            ],
        });
        expect(dataSource.transaction).toHaveBeenCalledTimes(1);
        const [[selectSql, selectParams]] = manager.query.mock.calls as unknown as [[string, unknown[]]];
        expect(selectSql).toContain("status = 'failed'");
        expect(selectSql).toContain('ORDER BY created_at, message_id');
        expect(selectParams).toEqual(['dispatch.delivery_complaint.updated', 2]);
        const [[sql, params]] = updates(manager) as unknown as [[string, unknown[][]]];
        expect(sql).toContain("status = 'pending'");
        expect(sql).toContain('attempts = 0');
        expect(sql).toContain("status = 'failed'");
        expect(params).toEqual([[MESSAGE_ID, second]]);
        const assignments = sql.slice(sql.indexOf('SET'), sql.indexOf('WHERE'));
        for (const column of ['message_id', 'payload', 'created_at', 'last_error', 'type']) expect(assignments).not.toContain(column);
    });

    it('takes the default limit and no type filter when the caller gives none', async () => {
        const { service, manager } = setupBatch([failedRow()]);

        await service.requeueBatch({});

        const [[, params]] = manager.query.mock.calls as unknown as [[string, unknown[]]];
        expect(params).toEqual([null, 100]);
    });

    it('is not an error when nothing failed: it answers 0 and writes nothing', async () => {
        const { service, manager } = setupBatch([], 0);

        const result = await service.requeueBatch({ type: 'dispatch.rma.authorization_requested' });

        expect(result).toMatchObject({ requeued: 0, remaining: 0, messages: [] });
        expect(updates(manager)).toHaveLength(0);
    });
});
