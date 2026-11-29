/**
 * ST-299.4 (ES-299) — Pruebas contrato/E2E de las actualizaciones del reclamo a CRM: el simulador de CRM reconstruye la
 * secuencia autorizada sin duplicado ni estado regresivo.
 *
 * Se diferencia de complaint-cases.e2e, return-pickup.e2e, route-batch-final-approval.e2e y outbound-messages-requeue.e2e,
 * que miran cada flujo por separado leyendo las filas del outbox (con el caso sembrado ya en el estado que necesitan). Acá
 * cada reclamo va de punta a punta por endpoints y consumidores reales, desde `crm.delivery_complaint.opened` hasta la
 * recepción, el publicador real saca los avisos y solo se juzga lo que recibe el consumidor simulado: secuencia completa
 * contra una tabla resuelta a mano, reordenamiento, duplicados, caída y recuperación del broker, reproceso, contrato y
 * ausencia de datos privados en payloads, logs y alertas.
 *
 * Usa el bus en memoria (el broker «caído» es el `publish` del bus que falla). La caída de transporte contra un broker real
 * está en complaint-updates-crm.pubsub.e2e-spec.ts.
 */
import type { INestApplication } from '@nestjs/common';
import { Logger, ValidationPipe } from '@nestjs/common';
import { resolve } from 'node:path';
import { DataSource } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { MemoryMessageBusAdapter } from '../src/plugins/messaging/memory/memory-message-bus.adapter.js';
import { MessageValidator } from '../src/plugins/messaging/envelope/message-validator.js';
import type { OutboxPublisherService } from '../src/modules/messaging/outbound-messages/services/outbox-publisher.service.js';
import {
    BASE_FIELDS, ComplaintJourney, expectedTimeline, leaksIn, LogCapture, REFERENCES_BY_STATUS, summary,
    type Complaint, type ExpectedStep,
} from './helpers/complaint-crm-journey.js';
import { COMPLAINT_UPDATED, CrmComplaintConsumer } from './simulator/complaint-updates-crm.js';

const RUN = `MEM${Date.now().toString(36).toUpperCase()}`;
const CONTRACTS = MessageValidator.fromDirectory(resolve(process.cwd(), 'contracts/messages'));

const INVESTIGATION: ExpectedStep = { status: 'under_investigation' };
const RMA_PENDING: ExpectedStep[] = [INVESTIGATION, { status: 'authorization_pending' }];
const PLANNED: ExpectedStep[] = [...RMA_PENDING, { status: 'authorization_approved', at: 'approved' }, { status: 'pickup_planned' }];
const FULL_RETURN: ExpectedStep[] = [...PLANNED, { status: 'picked_up', at: 'collected' }, { status: 'receipt_complete', at: 'received' }];

function permutations<T>(items: T[]): T[][] {
    if (items.length <= 1) return [items];
    return items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]));
}

describe('ST-299.4 — el CRM simulado reconstruye las actualizaciones del reclamo (e2e)', { timeout: 60_000 }, () => {
    let app: INestApplication;
    let db: DataSource;
    let bus: MemoryMessageBusAdapter;
    let publisher: OutboxPublisherService;
    let journey: ComplaintJourney;
    const logs = new LogCapture();
    const crm = new CrmComplaintConsumer(CONTRACTS);
    const complaints: Complaint[] = [];
    /** Bodies handed to CRM, byte by byte, by case. */
    const wire = new Map<string, string[]>();
    let cursor = 0;

    /** Hands CRM what the broker has accepted since the last time. */
    const pump = () => {
        for (const { topic, payload } of bus.published.slice(cursor)) {
            if (topic !== COMPLAINT_UPDATED) continue;
            const raw = JSON.stringify(payload);
            const crmCaseId = (payload as { data: { crmCaseId: string } }).data.crmCaseId;
            wire.set(crmCaseId, [...(wire.get(crmCaseId) ?? []), raw]);
            crm.receive(raw);
        }
        cursor = bus.published.length;
    };

    /** One round of the real outbox publisher over everything that is due. */
    const publish = async () => {
        for (let round = 0; round < 20; round++) {
            const result = await publisher.publishPending();
            if (result.sent + result.retried + result.failed === 0) break;
        }
        pump();
    };

    const makeDue = (complaint: Complaint, ...versions: number[]) => db.query(
        `UPDATE outbound_messages SET next_attempt_at = NOW()
          WHERE crm_case_id = $1 AND status = 'pending' AND ($2::int[] = '{}' OR record_version = ANY($2::int[]))`,
        [complaint.crmCaseId, versions],
    );

    /**
     * Replaces the broker: `fault` decides, for each update of a case, whether it is refused (it throws and nothing arrives),
     * accepted with the confirmation lost (it arrives and then throws) or let through.
     */
    const brokerFault = (fault: (data: { crmCaseId: string; recordVersion: number }) => { error: Error; delivered?: boolean } | undefined) => {
        const real = bus.publish.bind(bus);
        return vi.spyOn(bus, 'publish').mockImplementation(async (topic, envelope) => {
            const outcome = topic === COMPLAINT_UPDATED ? fault(envelope.data as never) : undefined;
            if (outcome && !outcome.delivered) throw outcome.error;
            await real(topic, envelope);
            if (outcome) throw outcome.error;
        });
    };
    const unavailable = () => Object.assign(new Error('14 UNAVAILABLE: e2e broker down'), { code: 14 });

    const newComplaint = async () => {
        const complaint = await journey.open();
        complaints.push(complaint);
        return complaint;
    };

    /** The whole return up to the receipt Inventory confirms. */
    const walkReturn = async (complaint: Complaint, afterEachStep: () => Promise<unknown> = async () => undefined) => {
        await journey.investigate(complaint);
        await afterEachStep();
        await journey.decide(complaint, 'request_RMA');
        await afterEachStep();
        await journey.approve(complaint);
        await afterEachStep();
        await journey.approveRoute(complaint);
        await afterEachStep();
        await journey.driveToCustomer(complaint);
        await journey.collect(complaint);
        await afterEachStep();
        await journey.arrive(complaint);
        await journey.deliver('inventory.receipt.confirmed', journey.receipt(complaint, 'complete'));
        await afterEachStep();
    };

    /** What must hold at the end of every scenario: CRM, the outbox and the counter of the case tell the same story. */
    const expectSequence = async (complaint: Complaint, steps: ExpectedStep[]) => {
        expect(crm.timeline(complaint.crmCaseId)).toEqual(expectedTimeline(complaint, steps));
        expect(crm.current(complaint.crmCaseId)).toEqual(expectedTimeline(complaint, steps).at(-1));
        const applied = crm.appliedHistory(complaint.crmCaseId).map((data) => data.recordVersion);
        expect(applied).toEqual([...new Set(applied)].sort((a, b) => a - b));
        const rows = await journey.outboxRows(complaint);
        expect(rows.map((row) => [row.record_version, row.status])).toEqual(steps.map((_, index) => [index + 1, 'sent']));
        expect(crm.messagesOf(complaint.crmCaseId)).toEqual(rows.map((row) => row.payload));
        // Dispatch numbers them without holes, in the order the changes happened.
        const byCreation = [...rows].sort((a, b) => a.created_at.getTime() - b.created_at.getTime());
        expect(byCreation.map((row) => row.record_version)).toEqual(rows.map((row) => row.record_version));
        expect(await journey.recordCounter(complaint)).toBe(steps.length);
    };

    beforeAll(async () => {
        // The suite runs the publisher by hand, so the order of every attempt is decided here and not by a timer.
        process.env.OUTBOX_POLL_INTERVAL_MS = '0';
        process.env.DB_LOGS = 'false';
        // The customer notices of the pickups must not reach a real mail server from a test.
        process.env.SMTP_HOST = '127.0.0.1';
        process.env.SMTP_PORT = '1';

        const { Test } = await import('@nestjs/testing');
        const { AppModule } = await import('../src/app.module.js');
        const { AppConfig } = await import('../src/config/services/app.config.js');
        const { HttpExceptionFilter } = await import('../src/shared/filters/index.js');
        const { MessageBus } = await import('../src/plugins/messaging/message-bus.port.js');
        const { OutboxPublisherService: Publisher } = await import('../src/modules/messaging/outbound-messages/services/outbox-publisher.service.js');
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
        bus = moduleRef.get(MessageBus) as MemoryMessageBusAdapter;
        publisher = moduleRef.get(Publisher);

        journey = new ComplaintJourney(app, db, prefix, RUN, (topic, envelope) => bus.publishRaw(topic, envelope));
        await journey.setUp();
    }, 60_000);

    afterAll(async () => {
        logs.restore();
        vi.restoreAllMocks();
        if (db?.isInitialized) {
            await db.query(`DROP TRIGGER IF EXISTS trg_e2e_crmupd_mark ON outbound_messages`);
            await db.query(`DROP FUNCTION IF EXISTS fn_e2e_crmupd_mark()`);
            await journey?.cleanUp();
        }
        await app?.close();
    });

    describe('secuencia autorizada de cada desenlace, de punta a punta', () => {
        it.each(['no_return_required', 'not_confirmed'] as const)('dictamen %s: investigación y dictamen, sin RMA ni recojo', async (verdict) => {
            const complaint = await newComplaint();
            await publish();
            expect(crm.timeline(complaint.crmCaseId)).toEqual([]); // receiving and assigning are internal states

            await journey.investigate(complaint);
            await publish();
            await journey.decide(complaint, verdict);
            await publish();
            // Repeating the commands changes nothing, so CRM hears nothing.
            await journey.post(`/complaint-cases/${complaint.complaintId}/start-investigation`, { expectedVersion: 1 });
            await journey.decide(complaint, verdict);
            await publish();

            await expectSequence(complaint, [INVESTIGATION, { status: verdict }]);
            expect(await db.query(`SELECT 1 FROM dispatches WHERE source_order_ref = $1`, [complaint.rmaId])).toHaveLength(0);
        });

        it('RMA rechazado por Inventarios: un solo rechazo aunque lleguen repetidos, versiones nuevas con la misma causal o una aprobación tardía', async () => {
            const complaint = await newComplaint();
            await journey.investigate(complaint);
            await journey.decide(complaint, 'request_RMA');
            await publish();

            const rejection = await journey.deliver('inventory.return.authorization_rejected', journey.rejection(complaint, 'OUT_OF_WARRANTY', 2));
            await bus.publishRaw('inventory.return.authorization_rejected', rejection);
            await journey.deliver('inventory.return.authorization_rejected', journey.rejection(complaint, 'DAMAGE_BY_MISUSE', 1)); // older
            await journey.deliver('inventory.return.authorization_rejected', journey.rejection(complaint, 'OUT_OF_WARRANTY', 3)); // same cause
            await journey.deliver('inventory.return.requested', journey.approval(complaint), 'rejected'); // contradicts the rejection
            await publish();

            await expectSequence(complaint, [...RMA_PENDING, { status: 'authorization_rejected', reasonCode: 'OUT_OF_WARRANTY', at: 'rejected' }]);
            expect(await db.query(`SELECT 1 FROM dispatches WHERE source_order_ref = $1`, [complaint.rmaId])).toHaveLength(0);
        });

        it('RMA aprobado hasta la recepción completa; una versión nueva del caso en CRM solo cambia la correlación', async () => {
            const complaint = await newComplaint();
            await journey.investigate(complaint);
            await journey.decide(complaint, 'request_RMA');
            await publish();
            const approval = await journey.approve(complaint);
            await publish();
            // CRM sends a newer version of the case: it raises caseVersion, it is not an update by itself.
            await journey.crmSends(complaint, 2);
            await publish();
            expect(crm.timeline(complaint.crmCaseId)).toHaveLength(3);
            await bus.publishRaw('inventory.return.requested', approval); // redelivered by the broker
            await journey.deliver('inventory.return.requested', journey.approval(complaint, 2)); // a later version of the same RMA

            const route = await journey.approveRoute(complaint);
            await publish();
            expect((await journey.post(`/route-batches/${route.routeBatchId}/approve-final`, route.body)).status).toBe(409);
            await journey.driveToCustomer(complaint);
            const replayCollection = await journey.collect(complaint);
            expect(await replayCollection()).toBe(200);
            await publish();
            await journey.arrive(complaint);
            await publish();
            expect(crm.current(complaint.crmCaseId)!.status).toBe('picked_up'); // reaching the warehouse is not a receipt
            const receipt = await journey.deliver('inventory.receipt.confirmed', journey.receipt(complaint, 'complete'));
            await bus.publishRaw('inventory.receipt.confirmed', receipt);
            await journey.deliver('inventory.receipt.confirmed', { ...receipt, messageId: journey.envelope(receipt.type, 'inventory', 1, {}).messageId }); // same receipt, new message
            await publish();

            await expectSequence(complaint, FULL_RETURN.map((step, index) => ({ ...step, caseVersion: index >= 3 ? 2 : 1 })));
            expect(crm.arrivals(complaint.crmCaseId).map((arrival) => arrival.outcome)).toEqual(Array<string>(6).fill('applied'));
            expect(await journey.pickupStatus(complaint)).toBe('returned_to_warehouse');
        });

        it.each([
            ['with_differences', 'receipt_with_differences'],
            ['rejected', 'receipt_rejected'],
        ] as const)('recepción final %s: CRM recibe %s con su receiptId', async (result, status) => {
            const complaint = await newComplaint();
            await journey.investigate(complaint);
            await journey.decide(complaint, 'request_RMA');
            await journey.approve(complaint);
            await journey.approveRoute(complaint);
            await journey.driveToCustomer(complaint);
            await journey.collect(complaint);
            await journey.arrive(complaint);
            await journey.deliver('inventory.receipt.confirmed', journey.receipt(complaint, result));
            await publish();

            await expectSequence(complaint, [...PLANNED, { status: 'picked_up', at: 'collected' }, { status, at: 'received' }]);
            // In Dispatch the pickup is left in `incident` for the coordinator to review.
            expect(await journey.pickupStatus(complaint)).toBe('incident');
        });

        it('recojo fallido por incidencia del chofer: un solo aviso con la causal codificada, sin avisos posteriores', async () => {
            const complaint = await newComplaint();
            await journey.investigate(complaint);
            await journey.decide(complaint, 'request_RMA');
            await journey.approve(complaint);
            await journey.approveRoute(complaint);
            await journey.driveToCustomer(complaint);
            const replay = await journey.reportIncident(complaint, 'INC-CUST-ABSENT');
            expect(await replay()).toBe(200);
            const late = await journey.patch(`/dispatches/${complaint.pickupDispatchId}/status`, journey.statusBody('not_delivered'));
            expect(late.status).toBe(409);
            await publish();

            await expectSequence(complaint, [...PLANNED, { status: 'pickup_failed', reasonCode: 'INC_CUST_ABSENT', at: 'failed' }]);
        });

        it('recojo marcado not_delivered sin incidencia: causal genérica y una incidencia tardía no agrega otro fallo', async () => {
            const complaint = await newComplaint();
            await journey.investigate(complaint);
            await journey.decide(complaint, 'request_RMA');
            await journey.approve(complaint);
            await journey.approveRoute(complaint);
            await journey.driveToCustomer(complaint);
            const body = journey.statusBody('not_delivered');
            complaint.instants.failed = body.occurredAt;
            expect((await journey.patch(`/dispatches/${complaint.pickupDispatchId}/status`, body)).status).toBe(200);
            expect((await journey.patch(`/dispatches/${complaint.pickupDispatchId}/status`, body)).status).toBe(200);
            const lateIncident = await journey.post(`/dispatches/${complaint.pickupDispatchId}/incidents`, {
                incidentId: uuidv7(), reasonCode: 'INC-CUST-ABSENT', observations: journey.private.incidentObservations,
                occurredAt: body.occurredAt, lat: -12.123456, lng: -63.123456,
                evidenceId: await journey.addEvidence(complaint.pickupDispatchId!, 'photo'),
            }, 'driver');
            expect(lateIncident.status).toBe(409);
            // A receipt for goods that were never collected is an orphan: CRM must not hear about it.
            await journey.deliver('inventory.receipt.confirmed', journey.receipt(complaint, 'complete'));
            await publish();

            await expectSequence(complaint, [...PLANNED, { status: 'pickup_failed', reasonCode: 'PICKUP_NOT_COLLECTED', at: 'failed' }]);
        });

        it('RMA aprobado y cancelado por Inventarios antes de salir: pickup_cancelled y una aprobación posterior no lo reabre', async () => {
            const complaint = await newComplaint();
            await journey.investigate(complaint);
            await journey.decide(complaint, 'request_RMA');
            await journey.approve(complaint);
            const cancellation = await journey.deliver('inventory.return.cancelled', journey.cancellation(complaint, 'CUSTOMER_WITHDREW', 3));
            await bus.publishRaw('inventory.return.cancelled', cancellation);
            await journey.deliver('inventory.return.requested', journey.approval(complaint, 2)); // late and older than the cancellation
            await journey.deliver('inventory.return.requested', journey.approval(complaint, 4)); // newer: a cancelled stop is not reopened
            await publish();

            await expectSequence(complaint, [
                ...RMA_PENDING, { status: 'authorization_approved', at: 'approved' },
                { status: 'pickup_cancelled', reasonCode: 'CUSTOMER_WITHDREW', at: 'cancelled' },
            ]);
            expect(await journey.pickupStatus(complaint)).toBe('cancelled');
        });
    });

    describe('reordenamiento, duplicados y fallos del broker', () => {
        it.each([
            { name: 'el último estado llega primero', order: [6, 3, 5, 1, 4, 2], applied: [6] },
            { name: 'pares invertidos', order: [2, 1, 4, 3, 6, 5], applied: [2, 4, 6] },
        ])('reordenamiento por los reintentos del propio publicador ($name): sin estado regresivo y con la historia completa', async ({ order, applied }) => {
            const complaint = await newComplaint();
            await walkReturn(complaint);

            // Everything is refused once; then each version becomes due on its own, in the given order.
            const fault = brokerFault((data) => (data.crmCaseId === complaint.crmCaseId ? { error: unavailable() } : undefined));
            await publisher.publishPending();
            fault.mockRestore();
            expect((await journey.outboxRows(complaint)).map((row) => [row.status, row.attempts])).toEqual(Array(6).fill(['pending', 1]));

            const seen: number[] = [];
            let highest = 0;
            for (const version of order) {
                await db.query(`UPDATE outbound_messages SET next_attempt_at = NOW() + INTERVAL '1 hour' WHERE crm_case_id = $1 AND status = 'pending'`, [complaint.crmCaseId]);
                await makeDue(complaint, version);
                await publish();
                seen.push(version);
                highest = Math.max(highest, version);
                expect(crm.arrivals(complaint.crmCaseId).map((arrival) => arrival.recordVersion)).toEqual(seen);
                expect(crm.current(complaint.crmCaseId)!.recordVersion).toBe(highest);
            }

            expect(crm.appliedHistory(complaint.crmCaseId).map((data) => data.recordVersion)).toEqual(applied);
            expect(crm.timeline(complaint.crmCaseId)).toEqual(expectedTimeline(complaint, FULL_RETURN));
            expect(crm.current(complaint.crmCaseId)!.status).toBe('receipt_complete');
        });

        it('cualquier orden de llegada de los mensajes reales, cada uno dos veces, reconstruye la misma historia', async () => {
            const complaint = await newComplaint();
            await walkReturn(complaint, publish);
            const bodies = wire.get(complaint.crmCaseId)!;
            expect(bodies).toHaveLength(6);

            for (const arrival of permutations(bodies)) {
                const other = new CrmComplaintConsumer(CONTRACTS);
                for (const raw of [...arrival, ...[...arrival].reverse()]) other.receive(raw);
                const versions = other.appliedHistory(complaint.crmCaseId).map((data) => data.recordVersion);
                // One assertion per permutation: 720 of them stay fast and any failure names the order.
                expect({
                    timeline: summary(other.timeline(complaint.crmCaseId)),
                    current: other.current(complaint.crmCaseId)!.status,
                    regressed: versions.some((version, index) => index > 0 && version <= versions[index - 1]!),
                    violations: other.violations,
                }).toEqual({ timeline: summary(expectedTimeline(complaint, FULL_RETURN)), current: 'receipt_complete', regressed: false, violations: [] });
            }
        });

        it('caída del broker durante todo el reclamo: el negocio no espera, nada se da por enviado y al recuperarse llega la secuencia completa', async () => {
            const complaint = await newComplaint();
            const fault = brokerFault((data) => (data.crmCaseId === complaint.crmCaseId ? { error: unavailable() } : undefined));
            const attempt = async () => {
                await makeDue(complaint);
                await publish();
            };
            try {
                await walkReturn(complaint, attempt);
                // Every change committed although nothing left.
                expect(await journey.pickupStatus(complaint)).toBe('returned_to_warehouse');
                expect(crm.timeline(complaint.crmCaseId)).toEqual([]);
                await attempt();
                await attempt();
                const rows = await journey.outboxRows(complaint);
                expect(rows).toHaveLength(6);
                expect(rows.every((row) => row.status === 'pending' && row.attempts >= 3)).toBe(true);
                expect(rows.every((row) => row.last_error === '14 UNAVAILABLE: e2e broker down')).toBe(true);
                const alerts = await db.query(
                    `SELECT detail FROM audit_logs WHERE action = 'outbound_message_delayed' AND detail LIKE ANY($1::text[])`,
                    [rows.map((row) => `%${row.message_id}%`)],
                );
                expect(alerts).toHaveLength(6); // once per message, not once per attempt
            } finally {
                fault.mockRestore();
            }

            await attempt();
            await attempt(); // a second pass after recovery sends nothing again

            await expectSequence(complaint, FULL_RETURN);
            expect(crm.arrivals(complaint.crmCaseId)).toHaveLength(6);
        });

        it('el broker entrega pero se pierde la confirmación: se reenvía el mismo mensaje y CRM lo aplica una sola vez', async () => {
            const complaint = await newComplaint();
            await journey.investigate(complaint);
            await journey.decide(complaint, 'not_confirmed');
            const lost = new Set<number>();
            const fault = brokerFault((data) => {
                if (data.crmCaseId !== complaint.crmCaseId || lost.has(data.recordVersion)) return undefined;
                lost.add(data.recordVersion);
                return { error: unavailable(), delivered: true };
            });
            await publish();
            await makeDue(complaint);
            await publish();
            fault.mockRestore();

            expect(crm.arrivals(complaint.crmCaseId).map((a) => a.outcome).sort()).toEqual(['applied', 'applied', 'duplicate', 'duplicate']);
            expect(new Set(wire.get(complaint.crmCaseId)).size).toBe(2); // byte by byte the same two messages
            await expectSequence(complaint, [INVESTIGATION, { status: 'not_confirmed' }]);
        });

        it('publicado pero sin poder marcarse como enviado: no cuenta como fallo y la reentrega es el mismo mensaje', async () => {
            const complaint = await newComplaint();
            await journey.investigate(complaint);
            await db.query(`CREATE FUNCTION fn_e2e_crmupd_mark() RETURNS trigger AS $$
                BEGIN IF NEW.status = 'sent' AND NEW.crm_case_id = '${complaint.crmCaseId}' THEN RAISE EXCEPTION 'e2e: cannot mark'; END IF; RETURN NEW; END;
                $$ LANGUAGE plpgsql`);
            await db.query(`CREATE TRIGGER trg_e2e_crmupd_mark BEFORE UPDATE ON outbound_messages FOR EACH ROW EXECUTE FUNCTION fn_e2e_crmupd_mark()`);
            try {
                await publisher.publishPending();
                pump();
                expect((await journey.outboxRows(complaint)).map((row) => [row.status, row.attempts])).toEqual([['pending', 0]]);
            } finally {
                await db.query(`DROP TRIGGER IF EXISTS trg_e2e_crmupd_mark ON outbound_messages`);
                await db.query(`DROP FUNCTION IF EXISTS fn_e2e_crmupd_mark()`);
            }
            await makeDue(complaint); // the lease of the claim expires
            await publish();

            expect(crm.arrivals(complaint.crmCaseId)).toEqual([{ recordVersion: 1, outcome: 'applied' }, { recordVersion: 1, outcome: 'duplicate' }]);
            await expectSequence(complaint, [INVESTIGATION]);
        });

        it('un aviso rechazado de forma permanente no frena a los siguientes; reprocesado llega tarde y no revierte el estado', async () => {
            const complaint = await newComplaint();
            await journey.investigate(complaint);
            const refuseFirst = brokerFault((data) =>
                data.crmCaseId === complaint.crmCaseId && data.recordVersion === 1
                    ? { error: Object.assign(new Error('7 PERMISSION_DENIED: e2e'), { code: 7 }) }
                    : undefined);
            await publish();
            refuseFirst.mockRestore();
            const [failed] = await journey.outboxRows(complaint);
            expect(failed).toMatchObject({ status: 'failed', attempts: 1, last_error: '7 PERMISSION_DENIED: e2e' });

            await journey.decide(complaint, 'no_return_required');
            await publish();
            expect(summary(crm.timeline(complaint.crmCaseId))).toEqual(['2:no_return_required']);

            const path = `/outbound-messages/${failed!.message_id}/requeue`;
            expect((await journey.post(path, {}, null)).status).toBe(401);
            expect((await journey.post(path, {}, 'driver')).status).toBe(403);
            expect((await journey.post(path, {}, 'supervisor')).status).toBe(403);
            expect((await journey.outboxRows(complaint))[0]!.status).toBe('failed');
            expect((await journey.post(path, {})).status).toBe(200);
            await publish();

            expect(crm.arrivals(complaint.crmCaseId)).toEqual([{ recordVersion: 2, outcome: 'applied' }, { recordVersion: 1, outcome: 'stale' }]);
            expect(crm.current(complaint.crmCaseId)!.status).toBe('no_return_required');
            expect(crm.timeline(complaint.crmCaseId)).toEqual(expectedTimeline(complaint, [INVESTIGATION, { status: 'no_return_required' }]));
            const resent = (await journey.outboxRows(complaint))[0]!;
            expect(resent).toMatchObject({ status: 'sent', message_id: failed!.message_id, payload: failed!.payload });
        });
    });

    describe('contrato y privacidad de todo lo publicado', () => {
        it('CRM no encontró ambigüedades ni mensajes fuera de contrato, y recibió los 13 estados públicos', () => {
            expect(crm.violations).toEqual([]);
            expect([...new Set(crm.allMessages().map((message) => message.data.status))].sort()).toEqual(Object.keys(REFERENCES_BY_STATUS).sort());
        });

        it('cada mensaje lleva exactamente el sobre común y los campos de su estado, y valida contra el contrato', () => {
            const messages = crm.allMessages();
            expect(messages.length).toBeGreaterThan(50);
            for (const message of messages) {
                expect(Object.keys(message).sort()).toEqual(['data', 'messageId', 'occurredAt', 'schemaVersion', 'source', 'type']);
                expect(message).toMatchObject({ type: COMPLAINT_UPDATED, source: 'dispatch', schemaVersion: 1 });
                expect(Object.keys(message.data).sort()).toEqual([...BASE_FIELDS, ...REFERENCES_BY_STATUS[message.data.status]!].sort());
                expect(CONTRACTS.validate(COMPLAINT_UPDATED, message)).toEqual({ valid: true });
                // The contract is closed: the same message with one private field more would be refused.
                expect(CONTRACTS.validate(COMPLAINT_UPDATED, { ...message, data: { ...message.data, contactEmail: 'x@example.test' } }).valid).toBe(false);
            }
        });

        it('ningún payload lleva datos personales, texto libre, datos comerciales, evidencia, referencias de pedido ni tokens', () => {
            const published = [...wire.values()].flat().join('\n');
            const forbidden = [
                ...Object.values(journey.private), ...journey.secrets, ...complaints.map((c) => c.trackingCode),
                ...complaints.map((c) => `${c.deliveryRef}"`), 'DAMAGED_ITEM', '-12.123456', '-63.123456', 'WH-LPZ-01', 'http',
            ];

            expect(published.length).toBeGreaterThan(5_000);
            expect(leaksIn(published, forbidden)).toEqual([]);
        });

        it('los logs de todo el recorrido (incluidos fallos y reintentos) no muestran datos privados ni secretos', () => {
            const text = logs.text();
            // The capture is not empty and saw the paths that talk about these messages.
            for (const expected of ['not published, attempt 1', 'the broker looks down', 'the broker refused it for good', 'could not be marked as sent']) {
                expect(text).toContain(expected);
            }
            expect(text).toContain(complaints[0]!.crmCaseId);

            expect(leaksIn(text, [...Object.values(journey.private), ...journey.secrets, '71111999', '72222888', '-12.123456'])).toEqual([]);
        });

        it('el error guardado en el outbox y las alertas de publicación no copian el contenido del aviso', async () => {
            const stored = await db.query(
                `SELECT last_error AS text FROM outbound_messages WHERE crm_case_id LIKE $1 AND last_error IS NOT NULL
                  UNION ALL
                 SELECT a.detail FROM audit_logs a JOIN outbound_messages m ON a.detail LIKE '%' || m.message_id::text || '%'
                  WHERE m.crm_case_id LIKE $1 AND a.action LIKE 'outbound_message%'`,
                [`${journey.crmPrefix}%`],
            );
            const text = stored.map((row: { text: string }) => row.text).join('\n');

            expect(stored.length).toBeGreaterThan(6);
            expect(leaksIn(text, [...Object.values(journey.private), ...journey.secrets, 'recordVersion', 'rmaId', 'RMA-'])).toEqual([]);
        });
    });
});
