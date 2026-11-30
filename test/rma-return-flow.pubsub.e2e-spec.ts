/**
 * ST-308.5 (ES-308) — Pruebas E2E del flujo de devolución con CRM e Inventarios simulados sobre el emulador de Pub/Sub.
 *
 * Complementa rma-return-flow.e2e-spec.ts (bus en memoria, todos los desenlaces) con lo que ese bus no puede mostrar: el
 * adaptador real, un CRM y un Inventarios con sus propias suscripciones y una caída de transporte de verdad. Despachos
 * llega al emulador por un proxy TCP que la suite corta y vuelve a abrir; CRM e Inventarios van directo, como servicios
 * que siguen conectados. Se diferencia de complaint-updates-crm.pubsub, que solo mira los avisos a CRM.
 *
 * Se omite sin PUBSUB_EMULATOR_HOST. Necesita los recursos de `node scripts/pubsub/bootstrap.mjs`, la base con el esquema
 * de delivery-dispatch-db y ninguna otra instancia de Despachos escuchando el mismo emulador:
 *   PUBSUB_EMULATOR_HOST=localhost:8085 DB_HOST=... DB_PORT=... DB_NAME=... DB_USER=... DB_PASSWORD=... \
 *     npx vitest run --config ./vitest.config.e2e.ts rma-return-flow.pubsub
 */
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { PubSub, type Message, type Subscription } from '@google-cloud/pubsub';
import type { INestApplication } from '@nestjs/common';
import { Logger, ValidationPipe } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MessageValidator } from '../src/plugins/messaging/envelope/message-validator.js';
import { BrokerLink } from './helpers/broker-link.js';
import { ComplaintJourney, leaksIn, LogCapture, sleep, until, type Complaint, type Envelope } from './helpers/complaint-crm-journey.js';
import { finalStateOf, MessageTrail, ReturnReport } from './helpers/rma-return-report.js';
import { COMPLAINT_UPDATED, CrmComplaintConsumer } from './simulator/complaint-updates-crm.js';
import { INVENTORY_SUBSCRIPTIONS, InventoryReturnsSimulator } from './simulator/inventory-returns.js';

const EMULATOR_HOST = process.env.PUBSUB_EMULATOR_HOST;
const PROJECT_ID = process.env.PUBSUB_PROJECT_ID || 'delivery-dispatch-local';
const RUN = `RMP${randomBytes(4).toString('hex').toUpperCase()}`;
const CONTRACTS = MessageValidator.fromDirectory(resolve(process.cwd(), 'contracts/messages'));
const INBOUND_TOPICS = ['crm.delivery_complaint.opened', 'inventory.return.requested', 'inventory.return.cancelled', 'inventory.receipt.confirmed'];
const OUTBOUND_TOPICS = [COMPLAINT_UPDATED, ...INVENTORY_SUBSCRIPTIONS];
const UNTOUCHED_ORIGINAL = { dispatch: 'delivered', batch: 'in_execution', otherStops: ['assigned'] };
const numbered = (statuses: string[]) => statuses.map((status, index) => `${index + 1}:${status}`);
const PLANNED = ['under_investigation', 'authorization_pending', 'authorization_approved', 'pickup_planned'];

describe.skipIf(!EMULATOR_HOST)('ST-308.5 — devolución de punta a punta con el emulador de Pub/Sub', { timeout: 150_000 }, () => {
    let app: INestApplication;
    let db: DataSource;
    let client: PubSub;
    let link: BrokerLink;
    let journey: ComplaintJourney;
    const subscriptions: { name: string; listening: Subscription }[] = [];
    /** While true, Inventory applies what arrives and dies before acknowledging it (only the first time of each message). */
    let inventoryCrashesBeforeAck = false;
    const crashed = new Set<string>();
    const wire: string[] = [];
    const logs = new LogCapture();
    const crm = new CrmComplaintConsumer(CONTRACTS);
    const inventory = new InventoryReturnsSimulator(CONTRACTS);
    const trail = new MessageTrail();
    const report = new ReturnReport();

    const consume = (topic: string, message: Message) => {
        const raw = message.data.toString('utf8');
        if (!raw.includes(RUN)) {
            message.ack();
            return;
        }
        wire.push(raw);
        const isCrm = topic === COMPLAINT_UPDATED;
        const outcome = isCrm ? crm.receive(raw) : inventory.receive(topic, raw);
        trail.record('Despachos', isCrm ? 'CRM' : 'Inventarios', topic, JSON.parse(raw), outcome);
        const { messageId } = JSON.parse(raw) as { messageId: string };
        if (!isCrm && inventoryCrashesBeforeAck && !crashed.has(messageId)) {
            crashed.add(messageId);
            message.nack();
        } else {
            message.ack();
        }
    };

    /** CRM and Inventory publish straight to the broker: their connection is not the one that is cut. */
    const publishAs = async (topic: string, envelope: Envelope) => {
        await client.topic(topic).publishMessage({
            json: envelope,
            attributes: { messageId: envelope.messageId, type: envelope.type, source: envelope.source, schemaVersion: String(envelope.schemaVersion) },
        });
        trail.record(envelope.source === 'crm' ? 'CRM' : 'Inventarios', 'Despachos', topic, envelope, 'publicado');
    };

    const crmHas = (complaint: Complaint, versions: number) =>
        until(() => crm.timeline(complaint.crmCaseId), (timeline) => timeline.length >= versions, `${versions} updates of ${complaint.crmCaseId}`, 90_000);
    const inventoryPickupHas = (complaint: Complaint, count: number) =>
        until(() => inventory.pickupMessages(complaint.rmaId), (messages) => messages.length >= count, `${count} pickup messages of ${complaint.rmaId}`, 90_000);

    /** The messages Despachos queued about the return that have not reached the broker. */
    const queuedFor = (complaint: Complaint) => db.query(
        `SELECT type, status, attempts, last_error FROM outbound_messages
          WHERE (payload->'data'->>'crmCaseId' = $1 OR payload->'data'->>'rmaId' = $2 OR payload->'data'->>'salesOrderId' = $2) AND status <> 'sent' ORDER BY type`,
        [complaint.crmCaseId, complaint.rmaId],
    ) as Promise<{ type: string; status: string; attempts: number; last_error: string | null }[]>;

    /** Cuts the broker, runs the work and proves that it committed while everything it queued kept being retried. */
    const duringOutage = async (complaint: Complaint, expectedTypes: string[], work: () => Promise<void>) => {
        const heard = () => ({ crm: crm.timeline(complaint.crmCaseId).length, inventory: inventory.allMessages().length });
        const before = heard();
        await link.down();
        try {
            await work();
            const queued = await until(
                () => queuedFor(complaint),
                (rows) => rows.length === expectedTypes.length && rows.every((row) => row.attempts >= 1),
                'a failed attempt of every message queued during the outage',
            );
            expect(queued.map((row) => row.type)).toEqual([...expectedTypes].sort());
            expect(queued.filter((row) => row.status !== 'pending' || row.last_error === null)).toEqual([]);
            expect(heard()).toEqual(before);
        } finally {
            await link.up();
        }
        await until(() => queuedFor(complaint), (rows) => rows.length === 0, 'everything queued to leave after the outage', 90_000);
    };

    const requestAuthorization = async (complaint: Complaint) => {
        const request = await until(() => inventory.requestOf(complaint.complaintId), (found) => found !== undefined, 'the authorization request in Inventory');
        expect(request!.data.authorizationRequestId).toBe(complaint.authorizationRequestId);
        inventory.assignRma(complaint.authorizationRequestId!, complaint.rmaId);
    };

    const approve = async (complaint: Complaint) => {
        const envelope = journey.approval(complaint);
        inventory.decide({ kind: 'approved', rmaId: complaint.rmaId, recordVersion: 1 });
        await publishAs('inventory.return.requested', envelope);
        await until(() => journey.receiptStatus(envelope.messageId), (status) => status === 'processed', 'the approval to be processed');
        const [pickup] = await db.query(`SELECT dispatch_id FROM dispatches WHERE source_order_ref = $1`, [complaint.rmaId]);
        complaint.pickupDispatchId = Number(pickup.dispatch_id);
        journey.track(complaint.pickupDispatchId);
        return envelope;
    };

    const newComplaint = async () => {
        const complaint = await journey.open();
        await journey.putOnRunningRoute(complaint);
        return complaint;
    };

    beforeAll(async () => {
        const [host, port] = EMULATOR_HOST!.split(':');
        link = new BrokerLink({ host: host!, port: Number(port) });
        await link.up();
        // Explicit endpoint: the environment variable is about to point at the proxy.
        client = new PubSub({ projectId: PROJECT_ID, apiEndpoint: EMULATOR_HOST, emulatorMode: true });
        for (const topic of [...INBOUND_TOPICS, ...OUTBOUND_TOPICS]) {
            const [exists] = await client.topic(topic).exists();
            if (!exists) throw new Error(`Topic ${topic} is missing: run node scripts/pubsub/bootstrap.mjs first.`);
        }
        // The subscriptions of CRM and Inventory exist before anything is published, as the ones of the real consumers would.
        for (const topic of OUTBOUND_TOPICS) {
            const name = `${topic}.e2e-rma-${RUN}`;
            await client.topic(topic).createSubscription(name, { ackDeadlineSeconds: 10, retryPolicy: { minimumBackoff: { seconds: 1 }, maximumBackoff: { seconds: 2 } } });
            const listening = client.subscription(name);
            listening.on('message', (message: Message) => consume(topic, message));
            listening.on('error', () => undefined);
            subscriptions.push({ name, listening });
        }

        // The e2e config pins the in-memory bus; this suite needs the real adapter, behind the proxy.
        process.env.MESSAGING_ADAPTER = 'pubsub';
        process.env.PUBSUB_PROJECT_ID = PROJECT_ID;
        process.env.PUBSUB_EMULATOR_HOST = link.address;
        delete process.env.PUBSUB_INBOUND_TOPIC;
        delete process.env.PUBSUB_INBOUND_SUBSCRIPTION;
        process.env.OUTBOX_POLL_INTERVAL_MS = '200';
        process.env.OUTBOX_PUBLISH_TIMEOUT_MS = '1500';
        process.env.OUTBOX_SLOW_RETRY_SECONDS = '1';
        process.env.DB_LOGS = 'false';
        process.env.SMTP_HOST = '127.0.0.1';
        process.env.SMTP_PORT = '1';

        const { Test } = await import('@nestjs/testing');
        const { AppModule } = await import('../src/app.module.js');
        const { AppConfig } = await import('../src/config/services/app.config.js');
        const { HttpExceptionFilter } = await import('../src/shared/filters/index.js');
        const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
        app = moduleRef.createNestApplication();
        Logger.overrideLogger(logs);
        logs.captureProcessOutput();
        const prefix = app.get(AppConfig).apiPrefix;
        app.setGlobalPrefix(prefix);
        app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true, transformOptions: { enableImplicitConversion: false } }));
        app.useGlobalFilters(new HttpExceptionFilter());
        await app.init();
        // One server for the whole suite: letting supertest open one per request ends, over so many, in a reused socket hanging up.
        await app.listen(0, '127.0.0.1');
        db = moduleRef.get(DataSource);

        journey = new ComplaintJourney(app, db, prefix, RUN, publishAs);
        await journey.setUp();
    }, 120_000);

    afterAll(async () => {
        await link?.up(); // so the app can close its streams cleanly
        for (const { name, listening } of subscriptions) {
            await listening.close();
            await client.subscription(name).delete().catch(() => undefined);
        }
        await app?.close();
        logs.restore();
        await link?.down();
        await client?.close();
        // The app is closed, so the rows are removed through a connection of the suite.
        if (journey) {
            const cleaner = new DataSource({
                type: 'postgres', host: process.env.DB_HOST, port: Number(process.env.DB_PORT),
                username: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME,
            });
            await cleaner.initialize();
            try {
                await journey.cleanUp(cleaner);
            } finally {
                await cleaner.destroy();
            }
        }
    }, 60_000);

    it('devolución completa con dos caídas del bus y reentregas: el negocio avanza y los dos simuladores reconstruyen la historia', async () => {
        const complaint = await newComplaint();
        await journey.investigate(complaint);
        await crmHas(complaint, 1);

        // First outage: the verdict commits although the broker is unreachable; Inventory cannot have been asked yet.
        await duringOutage(complaint, ['dispatch.rma.authorization_requested', COMPLAINT_UPDATED], async () => {
            await journey.decide(complaint, 'request_RMA');
            expect(inventory.requestOf(complaint.complaintId)).toBeUndefined();
        });
        await requestAuthorization(complaint);
        const approval = await approve(complaint);
        await publishAs('inventory.return.requested', approval); // the broker delivers it twice
        await crmHas(complaint, 3);

        // Second outage, and Inventory dies once before acknowledging each message that arrives afterwards.
        inventoryCrashesBeforeAck = true;
        let receipt!: Envelope;
        await duringOutage(
            complaint,
            [
                'dispatch.return_pickup.status_changed', 'dispatch.return_pickup.status_changed', 'dispatch.return_pickup.status_changed',
                'dispatch.shipment.departed', COMPLAINT_UPDATED, COMPLAINT_UPDATED,
            ],
            async () => {
                await journey.approveRoute(complaint);
                await journey.driveToCustomer(complaint);
                await journey.collect(complaint);
                await journey.arrive(complaint);
            },
        );
        await inventoryPickupHas(complaint, 3);
        await until(
            () => inventory.arrivals.filter((arrival) => arrival.outcome === 'duplicate').length,
            (count) => count >= 4, 'the redelivery of what Inventory did not acknowledge', 60_000,
        );
        inventoryCrashesBeforeAck = false;

        receipt = journey.receipt(complaint, 'complete');
        inventory.decide({ kind: 'receipt', rmaId: complaint.rmaId, receiptId: complaint.receiptId!, result: 'complete' });
        await publishAs('inventory.receipt.confirmed', receipt);
        await publishAs('inventory.receipt.confirmed', receipt);
        await crmHas(complaint, 6);
        await sleep(4_000); // redeliveries and anything the client library buffered arrive now

        const final = await finalStateOf(db, complaint, inventory, crm);
        expect(final).toEqual({
            dispatch: {
                case: 'decided/request_RMA/approved', receipts: ['complete/applied'], original: UNTOUCHED_ORIGINAL, unsent: 0,
                pickups: [{ status: 'returned_to_warehouse', collected: true, arrivedAtWarehouse: true, batch: 'closed' }],
            },
            inventory: {
                authorization: 'approved', rmaId: complaint.rmaId, rmaVersion: 1, pickup: ['1:planned', '2:picked_up', '3:arrived'],
                pickupStatus: 'arrived', cancellationRequested: false, receipt: `${complaint.receiptId}:complete`,
            },
            crm: { current: 'receipt_complete', timeline: numbered([...PLANNED, 'picked_up', 'receipt_complete']) },
        });
        const applied = crm.appliedHistory(complaint.crmCaseId).map((data) => data.recordVersion);
        expect(applied).toEqual([...new Set(applied)].sort((a, b) => a - b));
        expect(inventory.violations).toEqual([]);
        expect(crm.violations).toEqual([]);
        report.scenarios.push({ name: 'Devolución completa con dos caídas del bus', complaint, final, messages: trail.of(complaint) });
    });

    it('cancelación pedida durante una caída: nada se cancela hasta que Inventarios la recibe y la confirma', async () => {
        const complaint = await newComplaint();
        await journey.investigate(complaint);
        await journey.decide(complaint, 'request_RMA');
        await requestAuthorization(complaint);
        await approve(complaint);
        await crmHas(complaint, 3);
        const status = async () => (await finalStateOf(db, complaint, inventory, crm)).dispatch;

        await duringOutage(complaint, ['dispatch.return_authorization.cancel_requested'], async () => {
            const response = await journey.post(`/pickup-orders/${complaint.pickupDispatchId}/cancel-request`, { reason: journey.private.decisionReason });
            expect(response.status, JSON.stringify(response.body)).toBe(200);
            expect((await status()).case).toBe('decided/request_RMA/cancel_pending');
            expect(inventory.cancelRequestOf(complaint.rmaId)).toBeUndefined();
        });
        const request = await until(() => inventory.cancelRequestOf(complaint.rmaId), (found) => found !== undefined, 'the cancellation request in Inventory');
        // Receiving the request cancels nothing by itself.
        expect((await status()).pickups[0]!.status).toBe('pickup_scheduled');

        // Inventory confirms while Despachos is cut off: the broker keeps it until the link is back.
        const confirmation = journey.cancellation(complaint, 'COORD_CANCELLED', 2);
        confirmation.data.cancellationRequestId = request!.messageId;
        await link.down();
        try {
            inventory.decide({ kind: 'cancelled', rmaId: complaint.rmaId, recordVersion: 2, reasonCode: 'COORD_CANCELLED' });
            await publishAs('inventory.return.cancelled', confirmation);
            await sleep(2_000);
            expect(await journey.receiptStatus(confirmation.messageId)).toBeNull();
            expect((await status()).pickups[0]!.status).toBe('pickup_scheduled');
        } finally {
            await link.up();
        }
        await until(() => journey.receiptStatus(confirmation.messageId), (found) => found === 'processed', 'the confirmation to be processed', 90_000);
        await publishAs('inventory.return.cancelled', confirmation);
        await crmHas(complaint, 4);
        await inventoryPickupHas(complaint, 1);
        await until(() => queuedFor(complaint), (rows) => rows.length === 0, 'everything queued to leave', 90_000);
        await sleep(4_000);

        const final = await finalStateOf(db, complaint, inventory, crm);
        expect(final).toEqual({
            dispatch: {
                case: 'decided/request_RMA/cancelled', receipts: [], original: UNTOUCHED_ORIGINAL, unsent: 0,
                pickups: [{ status: 'cancelled', collected: false, arrivedAtWarehouse: false, batch: null }],
            },
            inventory: {
                authorization: 'cancelled', rmaId: complaint.rmaId, rmaVersion: 2, pickup: ['1:cancelled'], pickupStatus: 'cancelled',
                cancellationRequested: true, receipt: null,
            },
            crm: { current: 'pickup_cancelled', timeline: numbered(['under_investigation', 'authorization_pending', 'authorization_approved', 'pickup_cancelled']) },
        });
        expect(inventory.violations).toEqual([]);
        expect(crm.violations).toEqual([]);
        report.scenarios.push({ name: 'Cancelación solicitada y confirmada con caídas del bus', complaint, final, messages: trail.of(complaint) });
    });

    it('lo que viajó por el broker, los logs y el reporte no llevan datos personales ni secretos', () => {
        const published = wire.join('\n');
        const { decisionReason, affectedItem, itemNotes, ...personal } = journey.private;
        const forbidden = [...Object.values(personal), ...journey.secrets, '-12.123456', '-63.123456'];
        const text = report.render('Devolución de punta a punta (emulador de Pub/Sub)', RUN);
        const path = report.write('rma-return-flow.pubsub.md', text);

        expect(wire.length).toBeGreaterThanOrEqual(15);
        expect(logs.text()).toContain('not published, attempt 1');
        expect(leaksIn(published, [...forbidden, itemNotes])).toEqual([]);
        expect(leaksIn(logs.text(), [...Object.values(journey.private), ...journey.secrets, '71111999', '72222888'])).toEqual([]);
        expect(report.scenarios).toHaveLength(2);
        expect(leaksIn(text, [...forbidden, decisionReason, affectedItem, itemNotes])).toEqual([]);
        if (path) process.stdout.write(`Reporte de la devolución con Pub/Sub: ${path}\n`);
    });
});
