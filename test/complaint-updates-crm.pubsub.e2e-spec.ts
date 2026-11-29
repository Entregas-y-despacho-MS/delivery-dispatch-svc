/**
 * ST-299.4 (ES-299) — Pruebas contrato/E2E de las actualizaciones del reclamo a CRM: caída y recuperación de un broker real.
 *
 * Complementa complaint-updates-crm.e2e-spec.ts (bus en memoria, todos los desenlaces) con lo que ese bus no puede mostrar:
 * el emulador de Google Cloud Pub/Sub con el adaptador real, un CRM simulado con su propia suscripción y una caída de
 * transporte de verdad. Despachos llega al emulador por un proxy TCP que la suite corta y vuelve a abrir; CRM e Inventarios
 * van directo, como servicios que siguen conectados. Ninguna otra suite corta la red del broker (crm-complaint-intake.pubsub
 * solo hace fallar `publish` con un doble, y para los acuses, no para estas actualizaciones).
 *
 * Se omite sin PUBSUB_EMULATOR_HOST. Necesita los recursos de `node scripts/pubsub/bootstrap.mjs`, la base con el esquema de
 * delivery-dispatch-db y ninguna otra instancia de Despachos escuchando el mismo emulador:
 *   PUBSUB_EMULATOR_HOST=localhost:8085 DB_HOST=... DB_PORT=... DB_NAME=... DB_USER=... DB_PASSWORD=... \
 *     npx vitest run --config ./vitest.config.e2e.ts complaint-updates-crm.pubsub
 */
import { randomBytes } from 'node:crypto';
import { connect, createServer, type Socket } from 'node:net';
import { resolve } from 'node:path';
import { PubSub, type Message, type Subscription } from '@google-cloud/pubsub';
import type { INestApplication } from '@nestjs/common';
import { Logger, ValidationPipe } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MessageValidator } from '../src/plugins/messaging/envelope/message-validator.js';
import {
    ComplaintJourney, expectedTimeline, leaksIn, LogCapture, sleep, until,
    type Complaint, type Envelope, type ExpectedStep,
} from './helpers/complaint-crm-journey.js';
import { COMPLAINT_UPDATED, CrmComplaintConsumer } from './simulator/complaint-updates-crm.js';

const EMULATOR_HOST = process.env.PUBSUB_EMULATOR_HOST;
const PROJECT_ID = process.env.PUBSUB_PROJECT_ID || 'delivery-dispatch-local';
const RUN = `PS${randomBytes(4).toString('hex').toUpperCase()}`;
const CONTRACTS = MessageValidator.fromDirectory(resolve(process.cwd(), 'contracts/messages'));
const INBOUND_TOPICS = [
    'crm.delivery_complaint.opened', 'inventory.return.requested', 'inventory.receipt.confirmed',
];

const FULL_RETURN: ExpectedStep[] = [
    { status: 'under_investigation' }, { status: 'authorization_pending' }, { status: 'authorization_approved', at: 'approved' },
    { status: 'pickup_planned' }, { status: 'picked_up', at: 'collected' }, { status: 'receipt_complete', at: 'received' },
];

/** The network between Dispatch and the broker, which the suite can cut and restore. */
class BrokerLink {
    private readonly sockets = new Set<Socket>();
    private readonly server = createServer((client) => {
        const upstream = connect(this.upstream.port, this.upstream.host);
        for (const [socket, other] of [[client, upstream], [upstream, client]] as const) {
            this.sockets.add(socket);
            socket.on('error', () => other.destroy());
            socket.on('close', () => { this.sockets.delete(socket); other.destroy(); });
        }
        client.pipe(upstream);
        upstream.pipe(client);
    });
    private port = 0;

    constructor(private readonly upstream: { host: string; port: number }) {}

    get address(): string {
        return `127.0.0.1:${this.port}`;
    }

    async up(): Promise<void> {
        if (this.server.listening) return;
        await new Promise<void>((done) => this.server.listen(this.port, '127.0.0.1', done));
        this.port = (this.server.address() as { port: number }).port;
    }

    /** Refuses new connections and drops the open ones. */
    async down(): Promise<void> {
        if (!this.server.listening) return;
        const closed = new Promise<void>((done) => this.server.close(() => done()));
        for (const socket of this.sockets) socket.destroy();
        await closed;
    }
}

describe.skipIf(!EMULATOR_HOST)('ST-299.4 — actualizaciones del reclamo a CRM con el emulador de Pub/Sub', { timeout: 120_000 }, () => {
    let app: INestApplication;
    let db: DataSource;
    let client: PubSub;
    let link: BrokerLink;
    let journey: ComplaintJourney;
    let crmSubscriptionName: string;
    let listening: Subscription | undefined;
    /** While true, CRM applies what arrives and dies before acknowledging it (only the first time of each message). */
    let crmCrashesBeforeAck = false;
    const crashed = new Set<string>();
    const wire: string[] = [];
    const logs = new LogCapture();
    const crm = new CrmComplaintConsumer(CONTRACTS);

    const startCrm = () => {
        listening = client.subscription(crmSubscriptionName);
        listening.on('message', (message: Message) => {
            const raw = message.data.toString('utf8');
            wire.push(raw);
            crm.receive(raw);
            const { messageId } = JSON.parse(raw) as { messageId: string };
            if (crmCrashesBeforeAck && !crashed.has(messageId)) {
                crashed.add(messageId);
                message.nack();
            } else {
                message.ack();
            }
        });
        listening.on('error', () => undefined);
    };
    const stopCrm = async () => {
        await listening?.close();
        listening = undefined;
    };

    /** CRM and Inventory publish straight to the broker: their connection is not the one that is cut. */
    const publishAs = async (topic: string, envelope: Envelope) => {
        await client.topic(topic).publishMessage({
            json: envelope,
            attributes: { messageId: envelope.messageId, type: envelope.type, source: envelope.source, schemaVersion: String(envelope.schemaVersion) },
        });
    };

    const crmHas = async (complaint: Complaint, versions: number) =>
        await until(() => crm.timeline(complaint.crmCaseId), (timeline) => timeline.length >= versions, `${versions} updates of ${complaint.crmCaseId}`, 90_000);

    const allSent = async (complaint: Complaint) =>
        await until(() => journey.outboxRows(complaint), (rows) => rows.every((row) => row.status === 'sent'), 'every update to be sent', 90_000);

    const expectReconstructed = (complaint: Complaint, steps: ExpectedStep[]) => {
        expect(crm.timeline(complaint.crmCaseId)).toEqual(expectedTimeline(complaint, steps));
        expect(crm.current(complaint.crmCaseId)).toEqual(expectedTimeline(complaint, steps).at(-1));
        const applied = crm.appliedHistory(complaint.crmCaseId).map((data) => data.recordVersion);
        expect(applied).toEqual([...new Set(applied)].sort((a, b) => a - b));
        expect(crm.violations).toEqual([]);
    };

    /** Cuts the broker, runs the work and proves that nothing left Dispatch while the updates it queued kept being retried. */
    const duringOutage = async (complaint: Complaint, expectedQueued: number, work: () => Promise<void>) => {
        const before = crm.timeline(complaint.crmCaseId).length;
        await link.down();
        try {
            await work();
            const queued = await until(
                async () => (await journey.outboxRows(complaint)).slice(before),
                (rows) => rows.length === expectedQueued && rows.every((row) => row.attempts >= 1),
                'a failed attempt of every update queued during the outage',
            );
            expect(queued.map((row) => row.status)).toEqual(Array(expectedQueued).fill('pending'));
            expect(queued.every((row) => row.last_error !== null)).toBe(true);
            expect(crm.timeline(complaint.crmCaseId)).toHaveLength(before);
        } finally {
            await link.up();
        }
    };

    beforeAll(async () => {
        const [host, port] = EMULATOR_HOST!.split(':');
        link = new BrokerLink({ host: host!, port: Number(port) });
        await link.up();
        // Explicit endpoint: the environment variable is about to point at the proxy.
        client = new PubSub({ projectId: PROJECT_ID, apiEndpoint: EMULATOR_HOST, emulatorMode: true });
        for (const topic of [...INBOUND_TOPICS, COMPLAINT_UPDATED]) {
            const [exists] = await client.topic(topic).exists();
            if (!exists) throw new Error(`Topic ${topic} is missing: run node scripts/pubsub/bootstrap.mjs first.`);
        }
        // The subscription of CRM exists before anything is published, as the one of the real consumer would.
        crmSubscriptionName = `${COMPLAINT_UPDATED}.e2e-crm-${RUN}`;
        await client.topic(COMPLAINT_UPDATED).createSubscription(crmSubscriptionName, {
            ackDeadlineSeconds: 10, retryPolicy: { minimumBackoff: { seconds: 1 }, maximumBackoff: { seconds: 2 } },
        });
        startCrm();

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
        db = moduleRef.get(DataSource);

        journey = new ComplaintJourney(app, db, prefix, RUN, publishAs);
        await journey.setUp();
    }, 90_000);

    afterAll(async () => {
        await link?.up(); // so the app can close its streams cleanly
        await stopCrm();
        await client?.subscription(crmSubscriptionName).delete().catch(() => undefined);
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

    it('dos caídas del broker en mitad de la devolución: el negocio avanza, y al recuperarse CRM reconstruye la secuencia sin duplicado ni retroceso', async () => {
        const complaint = await journey.open();
        await journey.investigate(complaint);
        await crmHas(complaint, 1);

        // First outage: the verdict commits at once although the broker is unreachable.
        await duringOutage(complaint, 1, async () => {
            const startedAt = Date.now();
            await journey.decide(complaint, 'request_RMA');
            expect(Date.now() - startedAt).toBeLessThan(5_000);
        });
        await crmHas(complaint, 2);

        // Dispatch also receives again once the link is back.
        const approval = await journey.approve(complaint);
        await publishAs('inventory.return.requested', approval); // the broker delivers it twice
        await crmHas(complaint, 3);

        // Second outage: the coordinator and the driver keep working, and Inventory confirms the receipt meanwhile.
        let receipt!: Envelope;
        await duringOutage(complaint, 2, async () => {
            await journey.approveRoute(complaint);
            await journey.driveToCustomer(complaint);
            await journey.collect(complaint);
            await journey.arrive(complaint);
            receipt = journey.receipt(complaint, 'complete');
            await publishAs('inventory.receipt.confirmed', receipt);
            await sleep(2_000);
            expect(await journey.receiptStatus(receipt.messageId)).toBeNull(); // Dispatch cannot hear it yet
        });
        await crmHas(complaint, 6);
        await publishAs('inventory.receipt.confirmed', receipt);

        const rows = await allSent(complaint);
        await sleep(4_000); // anything the client library buffered during the outage, and the redeliveries, arrives now
        expect(await journey.receiptStatus(receipt.messageId)).toBe('processed');
        expect(rows).toHaveLength(6);
        expect(await journey.recordCounter(complaint)).toBe(6);
        expect(crm.messagesOf(complaint.crmCaseId)).toEqual(rows.map((row) => row.payload));
        expectReconstructed(complaint, FULL_RETURN);
    });

    it('CRM caído y luego muriendo antes de confirmar: recibe lo acumulado, cada reentrega es un duplicado y el estado no retrocede', async () => {
        await stopCrm();
        const complaint = await journey.open();
        await journey.investigate(complaint);
        await journey.decide(complaint, 'no_return_required');
        await allSent(complaint);
        expect(crm.timeline(complaint.crmCaseId)).toEqual([]);

        crmCrashesBeforeAck = true;
        startCrm();
        await until(
            () => crm.arrivals(complaint.crmCaseId),
            (arrivals) => arrivals.filter((arrival) => arrival.outcome === 'duplicate').length >= 2,
            'the redelivery of both updates',
        );
        crmCrashesBeforeAck = false;

        const arrivals = crm.arrivals(complaint.crmCaseId);
        for (const version of [1, 2]) {
            const own = arrivals.filter((arrival) => arrival.recordVersion === version).map((arrival) => arrival.outcome);
            expect(own.length).toBeGreaterThanOrEqual(2);
            expect(own.slice(1).every((outcome) => outcome === 'duplicate')).toBe(true);
        }
        expectReconstructed(complaint, [{ status: 'under_investigation' }, { status: 'no_return_required' }]);
    });

    it('lo que viajó por el broker y los logs de las caídas no llevan datos privados ni secretos', () => {
        const published = wire.join('\n');
        const logged = logs.text();
        const forbidden = [...Object.values(journey.private), ...journey.secrets, '-12.123456', '-63.123456'];

        expect(wire.length).toBeGreaterThanOrEqual(10);
        for (const raw of wire) expect(CONTRACTS.validate(COMPLAINT_UPDATED, JSON.parse(raw))).toEqual({ valid: true });
        expect(logged).toContain('not published, attempt 1');
        expect(leaksIn(published, [...forbidden, 'DAMAGED_ITEM', 'WH-LPZ-01', 'http'])).toEqual([]);
        expect(leaksIn(logged, [...forbidden, '71111999', '72222888'])).toEqual([]);
    });
});
