// ST-299.3 (ES-299): authorized reprocess of an outbox message that gave up — POST /outbound-messages/:messageId/requeue —
// against the real AppModule and database, with its trail in the administrative audit (RF-A35). The messages it creates are
// deleted in afterAll.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OutboxPublisherService } from '../src/modules/messaging/outbound-messages/services/outbox-publisher.service.js';
import { buildEnvelope, type MessageEnvelope } from '../src/plugins/messaging/envelope/message-envelope.js';
import { AuditE2eHarness } from './helpers/audit-e2e.harness.js';

const TOPIC = 'dispatch.shipment.departed';

describe('requeue of an outbound message (ST-299.3)', () => {
    const h = new AuditE2eHarness('outbox-requeue');
    const created: string[] = [];

    const exampleData = (): Record<string, unknown> =>
        (JSON.parse(readFileSync(resolve(process.cwd(), 'contracts/messages/examples', `${TOPIC}.example.json`), 'utf8')) as MessageEnvelope).data;

    /** An outbox row in the given state, with a valid envelope, so the in-memory broker accepts it when it is published. */
    async function outboxRow(status: 'failed' | 'pending' | 'sent', attempts = 51, lastError: string | null = 'broker down'): Promise<string> {
        const envelope = buildEnvelope({ type: TOPIC, source: 'dispatch', data: exampleData() });
        created.push(envelope.messageId);
        await h.db.query(
            `INSERT INTO outbound_messages (message_id, status, type, payload, attempts, next_attempt_at, last_error)
             VALUES ($1, $2, $3, $4::jsonb, $5, NOW() + interval '1 day', $6)`,
            [envelope.messageId, status, TOPIC, JSON.stringify(envelope), attempts, lastError],
        );
        return envelope.messageId;
    }
    const rowOf = async (id: string) =>
        (await h.db.query(`SELECT status, attempts, last_error, next_attempt_at <= NOW() AS due FROM outbound_messages WHERE message_id = $1`, [id]))[0] as
            { status: string; attempts: number; last_error: string | null; due: boolean };

    beforeAll(async () => { await h.start(['admin', 'coordinator', 'supervisor', 'driver']); }, 30_000);
    afterAll(async () => {
        if (h.db?.isInitialized) await h.db.query('DELETE FROM outbound_messages WHERE message_id = ANY($1::uuid[])', [created]);
        await h.close();
    });

    it('puts a failed message back to pending, due now and with its attempts at 0, keeps the reason as history and audits who did it', async () => {
        const id = await outboxRow('failed', 51, '5 NOT_FOUND: topic does not exist');
        const call = h.call('post', `/outbound-messages/${id}/requeue`, h.users.coordinator.token);

        const res = await call.response;

        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ messageId: id, type: TOPIC, status: 'pending', previousAttempts: 51, lastError: '5 NOT_FOUND: topic does not exist' });
        expect(res.body.requeuedAt).toEqual(expect.any(String));
        expect(await rowOf(id)).toMatchObject({ status: 'pending', attempts: 0, last_error: '5 NOT_FOUND: topic does not exist', due: true });
        expect(await h.eventsOf(call.correlationId)).toEqual([expect.objectContaining({
            actor_user_id: h.users.coordinator.id, actor_role: 'coordinator', action: 'outbound_message.requeued',
            entity_type: 'outbound_message', entity_id: id, result: 'success', status_code: 200,
        })]);
    });

    it('the requeued message is the same one: the publisher sends it, marks it sent, and it is not queued twice', async () => {
        const id = await outboxRow('failed');
        await h.call('post', `/outbound-messages/${id}/requeue`, h.users.coordinator.token).response;

        await h.app.get(OutboxPublisherService).publishPending();

        expect(await rowOf(id)).toMatchObject({ status: 'sent' });
        expect(await h.db.query('SELECT 1 FROM outbound_messages WHERE message_id = $1', [id])).toHaveLength(1);
    });

    it.each(['pending', 'sent'] as const)('refuses a %s message (409), changes nothing and audits the refusal', async (status) => {
        const id = await outboxRow(status, 2, 'transient');
        const before = await rowOf(id);
        const call = h.call('post', `/outbound-messages/${id}/requeue`, h.users.coordinator.token);

        const res = await call.response;

        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({ error: 'OUTBOUND_MESSAGE_NOT_FAILED' });
        expect(await rowOf(id)).toEqual(before);
        expect(await h.eventsOf(call.correlationId)).toEqual([expect.objectContaining({
            action: 'outbound_message.requeued', entity_id: id, result: 'failed', status_code: 409,
        })]);
    });

    it('answers 404 for a message that does not exist and 400 for an id that is not a UUID v7', async () => {
        const unknown = await h.call('post', `/outbound-messages/${uuidv4().replace(/^(.{14})4/, '$17')}/requeue`, h.users.coordinator.token).response;
        const notV7 = await h.call('post', `/outbound-messages/${uuidv4()}/requeue`, h.users.coordinator.token).response;
        const garbage = await h.call('post', '/outbound-messages/not-a-uuid/requeue', h.users.coordinator.token).response;

        expect(unknown.status).toBe(404);
        expect(unknown.body).toMatchObject({ error: 'OUTBOUND_MESSAGE_NOT_FOUND' });
        expect(notV7.status).toBe(400);
        expect(garbage.status).toBe(400);
    });

    it.each(['admin', 'supervisor', 'driver'] as const)('denies the %s, changes nothing and audits the denial', async (role) => {
        const id = await outboxRow('failed');
        const call = h.call('post', `/outbound-messages/${id}/requeue`, h.users[role].token);

        const res = await call.response;

        expect(res.status).toBe(403);
        expect((await rowOf(id)).status).toBe('failed');
        expect(await h.eventsOf(call.correlationId)).toEqual([expect.objectContaining({
            actor_role: role, action: 'outbound_message.requeued', entity_id: id, result: 'denied', status_code: 403,
        })]);
    });

    it('answers 401 without a token and changes nothing', async () => {
        const id = await outboxRow('failed');

        const res = await h.call('post', `/outbound-messages/${id}/requeue`, null).response;

        expect(res.status).toBe(401);
        expect((await rowOf(id)).status).toBe('failed');
    });

    it('lets only one of two simultaneous requeues through', async () => {
        const id = await outboxRow('failed');

        const [a, b] = await Promise.all([
            h.call('post', `/outbound-messages/${id}/requeue`, h.users.coordinator.token).response,
            h.call('post', `/outbound-messages/${id}/requeue`, h.users.coordinator.token).response,
        ]);

        expect([a.status, b.status].sort()).toEqual([200, 409]);
    });
});
