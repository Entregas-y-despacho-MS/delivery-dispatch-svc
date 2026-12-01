import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DataSource } from 'typeorm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildEnvelope, type MessageEnvelope } from '../../../plugins/messaging/envelope/message-envelope.js';
import { MessageValidator } from '../../../plugins/messaging/envelope/message-validator.js';
import { generateMessageId } from '../../../plugins/messaging/envelope/uuid-v7.js';
import { MemoryMessageBusAdapter } from '../../../plugins/messaging/memory/memory-message-bus.adapter.js';
import { InboundMessage } from '../inbound-messages/entities/inbound-message.entity.js';
import { InboundMessagesService } from '../inbound-messages/services/inbound-messages.service.js';
import { OutboundMessage } from './entities/outbound-message.entity.js';
import {
    OUTBOUND_MESSAGE_DELAYED_ACTION,
    OUTBOUND_MESSAGE_FAILED_ACTION,
    OutboxPublisherConfig,
} from './services/outbox-publisher.config.js';
import { OutboxPublisherService } from './services/outbox-publisher.service.js';
import { OutboxService } from './services/outbox.service.js';

/**
 * Against a real PostgreSQL with the delivery-dispatch-db schema loaded. Skipped unless TEST_DB_PORT is set:
 *   TEST_DB_HOST=localhost TEST_DB_PORT=5432 TEST_DB_USER=... TEST_DB_PASSWORD=... TEST_DB_NAME=... \
 *     npx vitest run outbox.integration
 * It only touches the rows it creates and removes them afterwards.
 */
const PORT = process.env.TEST_DB_PORT;
const CONTRACTS_DIR = resolve(process.cwd(), 'contracts/messages');
const DEPARTED = 'dispatch.shipment.departed';
const STATUS_CHANGED = 'dispatch.transfer.status_changed';
const READY = 'inventory.shipment.ready';

const exampleData = (topic: string): Record<string, unknown> =>
    (JSON.parse(readFileSync(resolve(CONTRACTS_DIR, 'examples', `${topic}.example.json`), 'utf8')) as MessageEnvelope).data;

/** The real config class (its lease is derived from the batch size), fed by a plain getter. */
const config = (overrides: Record<string, number> = {}): OutboxPublisherConfig =>
    Object.assign(
        new OutboxPublisherConfig({
            get: (key: string) =>
                ({
                    OUTBOX_POLL_INTERVAL_MS: 0,
                    OUTBOX_SLOW_RETRY_SECONDS: 60,
                    OUTBOX_GIVE_UP_AFTER_MINUTES: 240,
                    OUTBOX_BATCH_SIZE: 20,
                    OUTBOX_LEASE_SECONDS: 60,
                    OUTBOX_PUBLISH_TIMEOUT_MS: 2000,
                })[key],
        } as never),
        overrides,
    );

describe.skipIf(!PORT)('outbox against PostgreSQL', () => {
    let dataSource: DataSource;
    const validator = MessageValidator.fromDirectory(CONTRACTS_DIR);
    const created: string[] = [];

    const newDeparted = (): MessageEnvelope => {
        const envelope = buildEnvelope({ type: DEPARTED, source: 'dispatch', data: exampleData(DEPARTED) });
        created.push(envelope.messageId);
        return envelope;
    };
    const newStatusChanged = (): MessageEnvelope => {
        const envelope = buildEnvelope({ type: STATUS_CHANGED, source: 'dispatch', data: exampleData(STATUS_CHANGED) });
        created.push(envelope.messageId);
        return envelope;
    };
    const outbox = () => new OutboxService(dataSource, validator);
    const brokerThatWorks = () => ({ publish: vi.fn().mockResolvedValue(undefined), subscribe: vi.fn() });
    const publisher = (bus: { publish: unknown }, cfg = config()) =>
        new OutboxPublisherService(dataSource, bus as never, cfg);
    const row = async (messageId: string) =>
        (
            (await dataSource.query(
                `SELECT status, attempts, next_attempt_at > NOW() AS waiting FROM outbound_messages WHERE message_id = $1`,
                [messageId],
            )) as { status: string; attempts: number; waiting: boolean }[]
        )[0];
    const lastErrorOf = async (messageId: string): Promise<string | null> =>
        ((await dataSource.query(`SELECT last_error FROM outbound_messages WHERE message_id = $1`, [messageId])) as { last_error: string | null }[])[0]
            .last_error;
    const makeDue = async (messageId: string) =>
        await dataSource.query(`UPDATE outbound_messages SET next_attempt_at = NOW() - interval '1 second' WHERE message_id = $1`, [
            messageId,
        ]);

    beforeAll(async () => {
        dataSource = new DataSource({
            type: 'postgres',
            host: process.env.TEST_DB_HOST ?? 'localhost',
            port: Number(PORT),
            username: process.env.TEST_DB_USER,
            password: process.env.TEST_DB_PASSWORD,
            database: process.env.TEST_DB_NAME,
            entities: [OutboundMessage, InboundMessage],
        });
        await dataSource.initialize();
    });

    afterEach(async () => {
        await dataSource.query(`DELETE FROM outbound_messages WHERE message_id = ANY($1::uuid[])`, [created]);
        await dataSource.query(`DELETE FROM inbound_messages WHERE message_id = ANY($1::uuid[])`, [created]);
        await dataSource.query(`DELETE FROM audit_logs WHERE action = ANY($1::text[]) AND detail LIKE ANY($2::text[])`, [
            [OUTBOUND_MESSAGE_FAILED_ACTION, OUTBOUND_MESSAGE_DELAYED_ACTION],
            created.map((id) => `%${id}%`),
        ]);
        created.length = 0;
    });

    afterAll(async () => {
        await dataSource?.destroy();
    });

    it('does not leave a message behind when the business transaction rolls back', async () => {
        const envelope = newDeparted();

        await expect(
            dataSource.transaction(async (manager) => {
                await outbox().enqueue(envelope, { manager });
                throw new Error('business failure');
            }),
        ).rejects.toThrow('business failure');

        expect(await row(envelope.messageId)).toBeUndefined();
    });

    it('queues the message when the business transaction commits, once per messageId', async () => {
        const envelope = newDeparted();

        await dataSource.transaction(async (manager) => {
            await outbox().enqueue(envelope, { manager });
        });
        const again = await outbox().enqueue(envelope);

        expect(again).toBe(false);
        expect(await row(envelope.messageId)).toMatchObject({ status: 'pending', attempts: 0 });
    });

    describe('complaint updates (ST-299.2)', () => {
        const UPDATED = 'dispatch.delivery_complaint.updated';
        const crmCaseId = `CRM-IT-${Date.now()}`;
        /** The contract example is a receipt; a status before the approval cannot carry the RMA fields, so they are dropped. */
        const withoutRma = (data: Record<string, unknown>): Record<string, unknown> => {
            const { rmaId: _rma, pickupDispatchId: _pickup, receiptId: _receipt, ...rest } = data;
            return rest;
        };
        const newUpdated = (recordVersion: number, patch: Record<string, unknown> = {}): MessageEnvelope => {
            const base = patch['status'] === undefined ? exampleData(UPDATED) : withoutRma(exampleData(UPDATED));
            const envelope = buildEnvelope({
                type: UPDATED,
                source: 'dispatch',
                data: { ...base, crmCaseId, recordVersion, ...patch },
            });
            created.push(envelope.messageId);
            return envelope;
        };
        const correlation = (recordVersion: number) => ({ crmCaseId, recordVersion });
        const count = async (version: number): Promise<number> =>
            Number(
                (
                    (await dataSource.query(
                        `SELECT count(*) AS n FROM outbound_messages WHERE crm_case_id = $1 AND record_version = $2`,
                        [crmCaseId, version],
                    )) as { n: string }[]
                )[0].n,
            );

        it('stores the case and the version and leaves nothing behind when the transaction rolls back', async () => {
            const envelope = newUpdated(1);

            await expect(
                dataSource.transaction(async (manager) => {
                    await outbox().enqueue(envelope, { manager, correlation: correlation(1) });
                    throw new Error('business failure');
                }),
            ).rejects.toThrow('business failure');

            expect(await count(1)).toBe(0);
        });

        it('queues one message per (case, version) even when the repeat carries another messageId', async () => {
            const first = newUpdated(1);
            const repeat = newUpdated(1);

            const queued = await outbox().enqueue(first, { correlation: correlation(1) });
            const again = await outbox().enqueue(repeat, { correlation: correlation(1) });

            expect(queued).toBe(true);
            expect(again).toBe(false);
            expect(await count(1)).toBe(1);
            expect(await row(repeat.messageId)).toBeUndefined();
        });

        it('keeps the versions of one case side by side and publishes the oldest first', async () => {
            const v1 = newUpdated(1);
            const v2 = newUpdated(2, { status: 'no_return_required' });
            await outbox().enqueue(v1, { correlation: correlation(1) });
            await outbox().enqueue(v2, { correlation: correlation(2) });
            const bus = brokerThatWorks();

            await publisher(bus).publishPending();

            const sentVersions = bus.publish.mock.calls
                .filter(([topic]) => topic === UPDATED)
                .map(([, payload]) => (payload as MessageEnvelope).data['recordVersion']);
            expect(sentVersions.slice(0, 2)).toEqual([1, 2]);
        });

        it('leaves the correlation empty for messages that have none', async () => {
            const envelope = newDeparted();
            await outbox().enqueue(envelope);

            const [stored] = (await dataSource.query(
                `SELECT crm_case_id, record_version, last_error FROM outbound_messages WHERE message_id = $1`,
                [envelope.messageId],
            )) as { crm_case_id: string | null; record_version: number | null; last_error: string | null }[];
            expect(stored).toEqual({ crm_case_id: null, record_version: null, last_error: null });
        });
    });

    it('publishes a pending message, marks it sent and does not publish it again', async () => {
        const envelope = newDeparted();
        await outbox().enqueue(envelope);
        const bus = brokerThatWorks();

        const first = await publisher(bus).publishPending();
        const second = await publisher(bus).publishPending();

        expect(first.sent).toBeGreaterThanOrEqual(1);
        expect(second.sent).toBe(0);
        expect(bus.publish).toHaveBeenCalledTimes(1);
        expect(bus.publish).toHaveBeenCalledWith(DEPARTED, expect.objectContaining({ messageId: envelope.messageId }));
        expect(await row(envelope.messageId)).toMatchObject({ status: 'sent', attempts: 1 });
    });

    it('survives a broker outage: retries with a wait, then publishes when the broker is back', async () => {
        const envelope = newDeparted();
        await outbox().enqueue(envelope);
        const bus = { publish: vi.fn().mockRejectedValue(new Error('broker down')), subscribe: vi.fn() };

        const outage = await publisher(bus).publishPending();
        expect(outage.retried).toBe(1);
        expect(await row(envelope.messageId)).toMatchObject({ status: 'pending', attempts: 1, waiting: true });

        // Still waiting: not claimed again before next_attempt_at.
        await publisher(bus).publishPending();
        expect(bus.publish).toHaveBeenCalledTimes(1);

        // Broker restored and the wait elapsed.
        bus.publish.mockResolvedValue(undefined);
        await makeDue(envelope.messageId);
        await publisher(bus).publishPending();

        expect(bus.publish).toHaveBeenCalledTimes(2);
        expect(await row(envelope.messageId)).toMatchObject({ status: 'sent', attempts: 2 });
    });

    it('keeps a delivery-result message pending during broker failure and publishes it after recovery', async () => {
        const envelope = newStatusChanged();
        await outbox().enqueue(envelope);
        const bus = { publish: vi.fn().mockRejectedValue(new Error('broker down')), subscribe: vi.fn() };

        const outage = await publisher(bus).publishPending();
        expect(outage.retried).toBe(1);
        expect(await row(envelope.messageId)).toMatchObject({ status: 'pending', attempts: 1, waiting: true });

        bus.publish.mockResolvedValue(undefined);
        await makeDue(envelope.messageId);
        const recovered = await publisher(bus).publishPending();

        expect(recovered.sent).toBe(1);
        expect(bus.publish).toHaveBeenCalledTimes(2);
        expect(bus.publish).toHaveBeenLastCalledWith(STATUS_CHANGED, expect.objectContaining({
            messageId: envelope.messageId,
            data: expect.objectContaining({ status: 'not_delivered', recordVersion: 7 }),
        }));
        expect(await row(envelope.messageId)).toMatchObject({ status: 'sent', attempts: 2 });
    });

    const alertsOf = async (messageId: string, action: string) =>
        (await dataSource.query(`SELECT user_id, detail FROM audit_logs WHERE action = $1 AND detail LIKE $2`, [
            action,
            `%${messageId}%`,
        ])) as { user_id: number | null; detail: string }[];

    const failRound = async (bus: { publish: unknown }, messageId: string) => {
        await publisher(bus).publishPending();
        await makeDue(messageId);
    };

    it('after the 3 fast failures raises one alert, keeps the message pending and sends it when the broker is back', async () => {
        const envelope = newDeparted();
        await outbox().enqueue(envelope);
        const bus = { publish: vi.fn().mockRejectedValue(new Error('broker down')), subscribe: vi.fn() };

        for (let failure = 1; failure <= 3; failure++) await failRound(bus, envelope.messageId);

        expect(await row(envelope.messageId)).toMatchObject({ status: 'pending', attempts: 3 });
        const delayed = await alertsOf(envelope.messageId, OUTBOUND_MESSAGE_DELAYED_ACTION);
        expect(delayed).toHaveLength(1);
        expect(delayed[0].user_id).toBeNull();
        expect(JSON.parse(delayed[0].detail)).toMatchObject({ messageId: envelope.messageId, type: DEPARTED, attempts: 3 });

        // Slow phase: the 4th failure waits a minute (not claimed again until then), is not alerted
        // again, and the message is not lost.
        await publisher(bus).publishPending();
        expect(await row(envelope.messageId)).toMatchObject({ status: 'pending', attempts: 4, waiting: true });
        const callsBefore = bus.publish.mock.calls.length;
        await publisher(bus).publishPending();
        expect(bus.publish.mock.calls.length).toBe(callsBefore);
        await makeDue(envelope.messageId);
        await failRound(bus, envelope.messageId);
        expect(await row(envelope.messageId)).toMatchObject({ status: 'pending', attempts: 5 });
        expect(await alertsOf(envelope.messageId, OUTBOUND_MESSAGE_DELAYED_ACTION)).toHaveLength(1);
        expect(await alertsOf(envelope.messageId, OUTBOUND_MESSAGE_FAILED_ACTION)).toHaveLength(0);

        // Broker restored, much later: the message goes out.
        bus.publish.mockResolvedValue(undefined);
        await publisher(bus).publishPending();
        expect(await row(envelope.messageId)).toMatchObject({ status: 'sent', attempts: 6 });
    });

    it('gives up after the window: leaves the message failed and writes one alert in audit_logs', async () => {
        const envelope = newDeparted();
        await outbox().enqueue(envelope);
        const bus = { publish: vi.fn().mockRejectedValue(new Error('broker down')), subscribe: vi.fn() };
        for (let failure = 1; failure <= 4; failure++) await failRound(bus, envelope.messageId);
        expect(await row(envelope.messageId)).toMatchObject({ status: 'pending', attempts: 4 });

        // The message has been waiting longer than the window (240 min).
        await dataSource.query(`UPDATE outbound_messages SET created_at = NOW() - interval '241 minutes' WHERE message_id = $1`, [
            envelope.messageId,
        ]);
        await publisher(bus).publishPending();

        expect(await row(envelope.messageId)).toMatchObject({ status: 'failed', attempts: 5 });
        expect(await lastErrorOf(envelope.messageId)).toBe('broker down'); // observable and, being failed, reprocessable
        const failed = await alertsOf(envelope.messageId, OUTBOUND_MESSAGE_FAILED_ACTION);
        expect(failed).toHaveLength(1);
        expect(failed[0].user_id).toBeNull();
        expect(JSON.parse(failed[0].detail)).toMatchObject({
            messageId: envelope.messageId,
            type: DEPARTED,
            attempts: 5,
            lastError: 'broker down',
        });

        // `failed` is terminal: it is never claimed again.
        bus.publish.mockClear();
        await publisher(bus).publishPending();
        expect(bus.publish).not.toHaveBeenCalledWith(DEPARTED, expect.objectContaining({ messageId: envelope.messageId }));
    });

    it('a refusal the broker will not revoke leaves the message failed at the first attempt, with one alert, and it is never claimed again (ST-299.3)', async () => {
        const envelope = newDeparted();
        await outbox().enqueue(envelope);
        const refusing = {
            publish: vi.fn().mockRejectedValue(Object.assign(new Error('5 NOT_FOUND: topic does not exist\n    at secret (/app/x.js:1:1)'), { code: 5 })),
            subscribe: vi.fn(),
        };

        const first = await publisher(refusing).publishPending();

        expect(first.failed).toBeGreaterThanOrEqual(1);
        expect(await row(envelope.messageId)).toMatchObject({ status: 'failed', attempts: 1 });
        expect(await lastErrorOf(envelope.messageId)).toBe('5 NOT_FOUND: topic does not exist');
        const alerts = await alertsOf(envelope.messageId, OUTBOUND_MESSAGE_FAILED_ACTION);
        expect(alerts).toHaveLength(1);
        expect(JSON.parse(alerts[0].detail)).toMatchObject({ messageId: envelope.messageId, type: DEPARTED, attempts: 1, permanent: true });

        refusing.publish.mockClear();
        await publisher(refusing).publishPending();
        expect(refusing.publish).not.toHaveBeenCalledWith(DEPARTED, expect.objectContaining({ messageId: envelope.messageId }));
    });

    it('a transient error with a code (UNAVAILABLE) keeps the message pending and waiting for the next attempt (ST-299.3)', async () => {
        const envelope = newDeparted();
        await outbox().enqueue(envelope);
        const unavailable = { publish: vi.fn().mockRejectedValue(Object.assign(new Error('14 UNAVAILABLE: no connection'), { code: 14 })), subscribe: vi.fn() };

        await publisher(unavailable).publishPending();

        expect(await row(envelope.messageId)).toMatchObject({ status: 'pending', attempts: 1, waiting: true });
        expect(await alertsOf(envelope.messageId, OUTBOUND_MESSAGE_FAILED_ACTION)).toHaveLength(0);
    });

    it('stores a safe last_error on every failed attempt and keeps it as history once the message is sent (ST-299.2)', async () => {
        const envelope = newDeparted();
        await outbox().enqueue(envelope);
        expect(await lastErrorOf(envelope.messageId)).toBeNull();
        const failing = { publish: vi.fn().mockRejectedValue(new Error(`broker down\n    at secret (/app/payload.js:1:1)${'!'.repeat(900)}`)), subscribe: vi.fn() };

        await failRound(failing, envelope.messageId);

        expect(await row(envelope.messageId)).toMatchObject({ status: 'pending', attempts: 1 });
        expect(await lastErrorOf(envelope.messageId)).toBe('broker down');

        await makeDue(envelope.messageId);
        await publisher(brokerThatWorks()).publishPending();
        expect(await row(envelope.messageId)).toMatchObject({ status: 'sent' });
        expect(await lastErrorOf(envelope.messageId)).toBe('broker down');
    });

    it('cuts a very long publish error to the column instead of failing to register it', async () => {
        const envelope = newDeparted();
        await outbox().enqueue(envelope);
        const failing = { publish: vi.fn().mockRejectedValue(new Error('e'.repeat(2000))), subscribe: vi.fn() };

        await failRound(failing, envelope.messageId);

        expect(await row(envelope.messageId)).toMatchObject({ status: 'pending', attempts: 1 });
        expect((await lastErrorOf(envelope.messageId))?.length).toBe(500);
    });

    it('lets two publishers work at the same time without publishing a message twice', async () => {
        const envelopes = Array.from({ length: 6 }, newDeparted);
        for (const envelope of envelopes) await outbox().enqueue(envelope);
        const published: string[] = [];
        const bus = {
            publish: vi.fn(async (_topic: string, message: MessageEnvelope) => {
                await new Promise((done) => setTimeout(done, 20));
                published.push(message.messageId);
            }),
            subscribe: vi.fn(),
        };

        await Promise.all([
            publisher(bus, config({ batchSize: 3 })).publishPending(),
            publisher(bus, config({ batchSize: 3 })).publishPending(),
        ]);

        const mine = published.filter((id) => created.includes(id));
        expect(new Set(mine).size).toBe(mine.length);
        expect(mine.length).toBeGreaterThanOrEqual(1);
    });

    it('records receipts once and keeps the first one', async () => {
        const log = new InboundMessagesService(dataSource.getRepository(InboundMessage), dataSource);
        const messageId = generateMessageId();
        created.push(messageId);

        const first = await log.record({ messageId, status: 'processed', type: READY, source: 'inventory' });
        const second = await log.record({
            messageId,
            status: 'rejected',
            type: READY,
            source: 'inventory',
            errorDetail: 'late',
        });

        expect(first).toBe(true);
        expect(second).toBe(false);
        expect(await log.wasProcessed(messageId)).toBe(true);
        const [stored] = (await dataSource.query(`SELECT status, error_detail FROM inbound_messages WHERE message_id = $1`, [
            messageId,
        ])) as { status: string; error_detail: string | null }[];
        expect(stored).toEqual({ status: 'processed', error_detail: null });
    });

    it('ignores a repeated incoming message through the database receipt log', async () => {
        const log = new InboundMessagesService(dataSource.getRepository(InboundMessage), dataSource);
        const bus = new MemoryMessageBusAdapter(validator, log);
        const handler = vi.fn().mockResolvedValue(undefined);
        await bus.subscribe(READY, handler);
        const message = buildEnvelope({ type: READY, source: 'inventory', data: exampleData(READY) });
        created.push(message.messageId);

        await bus.publish(READY, message);
        // A new bus instance (a restarted service) still knows the message: the receipt is in the database.
        const restarted = new MemoryMessageBusAdapter(validator, log);
        await restarted.subscribe(READY, handler);
        const outcome = await restarted.publishRaw(READY, message);

        expect(outcome).toBe('duplicate');
        expect(handler).toHaveBeenCalledTimes(1);
    });

    it('stores a rejected incoming message with its errors', async () => {
        const log = new InboundMessagesService(dataSource.getRepository(InboundMessage), dataSource);
        const bus = new MemoryMessageBusAdapter(validator, log);
        await bus.subscribe(READY, vi.fn());
        const message = buildEnvelope({ type: READY, source: 'inventory', data: {} });
        created.push(message.messageId);

        const outcome = await bus.publishRaw(READY, message);

        expect(outcome).toBe('rejected');
        const [stored] = (await dataSource.query(`SELECT status, error_detail FROM inbound_messages WHERE message_id = $1`, [
            message.messageId,
        ])) as { status: string; error_detail: string }[];
        expect(stored.status).toBe('rejected');
        expect(JSON.parse(stored.error_detail).length).toBeGreaterThan(0);
    });
});
