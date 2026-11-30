/**
 * ST-308.5 (ES-308) — Pruebas E2E: demostrar el flujo de devolución de punta a punta, con CRM e Inventarios simulados.
 *
 * Se diferencia de return-pickup.e2e, return-pickup-exception.e2e y pickup-orders.e2e (un endpoint por vez, con el recojo
 * sembrado en el estado que necesitan) y de complaint-updates-crm.e2e (solo lo que oye CRM). Acá cada devolución nace del
 * reclamo de CRM, Inventarios decide únicamente con lo que RECIBE de Despachos, y cada escenario termina contra un estado
 * final resuelto a mano en los tres lados (Despachos, Inventarios simulado y CRM simulado). El despacho reclamado va en una
 * ruta que sigue en ejecución, que no debe cambiar en ningún caso.
 *
 * Lo que un criterio pide y la aplicación todavía NO hace queda en `it.fails` / `it.todo` con el título «NO SE CUMPLE»: el
 * `it.fails` ejecuta el criterio de verdad y se pone en rojo el día que se implemente, para reemplazarlo por la prueba normal.
 *
 * Usa el bus en memoria; contra el emulador de Pub/Sub, ver rma-return-flow.pubsub.e2e-spec.ts. El reporte de ejecución
 * (mensajes e IDs correlacionados y estados finales, sin datos personales) se escribe solo si se pide:
 *   RMA_FLOW_REPORT_DIR=/tmp/rma DB_HOST=... DB_PORT=... DB_NAME=... DB_USER=... DB_PASSWORD=... \
 *     npx vitest run --config ./vitest.config.e2e.ts rma-return-flow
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
import { ComplaintJourney, leaksIn, LogCapture, type Complaint, type Envelope } from './helpers/complaint-crm-journey.js';
import { finalStateOf, MessageTrail, ReturnReport, type ReturnFinalState } from './helpers/rma-return-report.js';
import { COMPLAINT_UPDATED, CrmComplaintConsumer } from './simulator/complaint-updates-crm.js';
import {
    AUTHORIZATION_REQUESTED, CANCEL_REQUESTED, INVENTORY_SUBSCRIPTIONS, InventoryReturnsSimulator, PICKUP_EXCEPTION_REPORTED,
    PICKUP_STATUS_CHANGED, SHIPMENT_DEPARTED, TRANSFER_STATUS_CHANGED,
} from './simulator/inventory-returns.js';

const RUN = `RMF${Date.now().toString(36).toUpperCase()}`;
const CONTRACTS = MessageValidator.fromDirectory(resolve(process.cwd(), 'contracts/messages'));
const COMPLAINT_ACKS = ['dispatch.delivery_complaint.received', 'dispatch.delivery_complaint.rejected'];
const REQUESTED = 'inventory.return.requested';
const AUTHORIZATION_REJECTED = 'inventory.return.authorization_rejected';
const CANCELLED = 'inventory.return.cancelled';
const RECEIPT = 'inventory.receipt.confirmed';

// ---- the reference table: what each side must hold, solved by hand ---------------------------------------------------

const UNTOUCHED_ORIGINAL = { dispatch: 'delivered', batch: 'in_execution', otherStops: ['assigned'] };
const CRM_PENDING = ['under_investigation', 'authorization_pending'];
const CRM_APPROVED = [...CRM_PENDING, 'authorization_approved'];
const CRM_PLANNED = [...CRM_APPROVED, 'pickup_planned'];

const numbered = (statuses: string[]) => statuses.map((status, index) => `${index + 1}:${status}`);
const crmHolds = (statuses: string[]) => ({ current: statuses.at(-1)!, timeline: numbered(statuses) });
const stop = (status: string, collected: boolean, arrivedAtWarehouse: boolean, batch: string | null) => ({ status, collected, arrivedAtWarehouse, batch });

interface Expected {
    authorization: 'approved' | 'rejected' | 'cancelled' | 'cancel_pending';
    pickups: ReturnType<typeof stop>[];
    receipts?: string[];
    inventory: {
        authorization: 'pending' | 'approved' | 'rejected' | 'cancelled';
        rmaVersion: number;
        pickup: string[];
        pickupStatus: string | null;
        cancellationRequested?: boolean;
        receipt?: string;
        withoutRma?: boolean;
    };
    crm: string[];
}

describe('ST-308.5 — devolución de punta a punta con CRM e Inventarios simulados (e2e)', { timeout: 90_000 }, () => {
    let app: INestApplication;
    let db: DataSource;
    let bus: MemoryMessageBusAdapter;
    let publisher: OutboxPublisherService;
    let journey: ComplaintJourney;
    const logs = new LogCapture();
    const crm = new CrmComplaintConsumer(CONTRACTS);
    const inventory = new InventoryReturnsSimulator(CONTRACTS);
    const trail = new MessageTrail();
    const report = new ReturnReport();
    /** Bodies delivered to Inventory, byte by byte. */
    const toInventory: string[] = [];
    let cursor = 0;

    // ---- the broker -------------------------------------------------------------------------------------------------

    /** Hands each simulator what the broker has accepted since the last time. Only the messages of this run. */
    const pump = () => {
        for (const { topic, payload } of bus.published.slice(cursor)) {
            const raw = JSON.stringify(payload);
            if (!raw.includes(RUN)) continue;
            if (topic === COMPLAINT_UPDATED) trail.record('Despachos', 'CRM', topic, payload, crm.receive(raw));
            else if (COMPLAINT_ACKS.includes(topic)) trail.record('Despachos', 'CRM', topic, payload, 'acuse');
            else if (INVENTORY_SUBSCRIPTIONS.includes(topic)) {
                toInventory.push(raw);
                trail.record('Despachos', 'Inventarios', topic, payload, inventory.receive(topic, raw));
            }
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

    /** A message of CRM or Inventory reaching Despachos, with what the real pipeline did with it. */
    const send = async (topic: string, envelope: Envelope) => {
        const before = bus.deadLettersOf(topic).length;
        const outcome = await bus.publishRaw(topic, envelope);
        const rejected = bus.deadLettersOf(topic).slice(before).at(-1);
        trail.record(envelope.source === 'crm' ? 'CRM' : 'Inventarios', 'Despachos', topic, envelope,
            rejected ? `dead-letter (${rejected.errors.map((error) => error.keyword).join(',')})` : (outcome ?? 'error (se reintenta)'));
        return outcome;
    };

    /** Sends a message that Despachos must send to the dead-letter, and answers why. */
    const refused = async (topic: string, envelope: Envelope) => {
        expect(await send(topic, envelope), `${topic} ${envelope.messageId}`).toBe('rejected');
        return bus.deadLettersOf(topic).at(-1)!.errors.map((error) => error.keyword);
    };

    /** The same content as a new message, tracked by the journey so its receipt is cleaned up. */
    const asNewMessage = (envelope: Envelope): Envelope => ({ ...envelope, messageId: journey.envelope(envelope.type, 'inventory', envelope.schemaVersion, {}).messageId });

    /** The broker delivers a message again (same `messageId`) and Inventory also sends it again as a new message. */
    const repeat = async (topic: string, envelope: Envelope) => {
        expect(await send(topic, envelope)).toBe('duplicate');
        expect(await send(topic, asNewMessage(envelope))).toBe('processed');
    };

    const brokerFault = (fault: (data: Record<string, unknown>, topic: string) => { error: Error; delivered?: boolean } | undefined) => {
        const real = bus.publish.bind(bus);
        return vi.spyOn(bus, 'publish').mockImplementation(async (topic, envelope) => {
            const outcome = JSON.stringify(envelope).includes(RUN) ? fault(envelope.data as Record<string, unknown>, topic) : undefined;
            if (outcome && !outcome.delivered) throw outcome.error;
            await real(topic, envelope);
            if (outcome) throw outcome.error;
        });
    };
    const unavailable = () => Object.assign(new Error('14 UNAVAILABLE: e2e broker down'), { code: 14 });

    /** Everything Despachos queued about a return, whatever the contract. */
    const outboxOf = (complaint: Complaint) => db.query(
        `SELECT message_id, type, status, attempts, last_error, payload FROM outbound_messages
          WHERE (payload->'data'->>'crmCaseId' = $1 OR payload->'data'->>'rmaId' = $2 OR payload->'data'->>'salesOrderId' = $2)
            AND type <> ALL($3::text[]) ORDER BY created_at, message_id`,
        [complaint.crmCaseId, complaint.rmaId, COMPLAINT_ACKS],
    ) as Promise<{ message_id: string; type: string; status: string; attempts: number; last_error: string | null; payload: unknown }[]>;
    const makeDue = (messageIds: string[]) => db.query(`UPDATE outbound_messages SET next_attempt_at = NOW() WHERE status = 'pending' AND message_id = ANY($1::uuid[])`, [messageIds]);

    // ---- the steps of a return --------------------------------------------------------------------------------------

    /** A complaint over a delivered dispatch whose route is still running. */
    const newComplaint = async () => {
        const complaint = await journey.open();
        await journey.putOnRunningRoute(complaint);
        await publish();
        return complaint;
    };

    const stopsOf = async (complaint: Complaint) => (await db.query(
        `SELECT d.dispatch_id, s.name AS status, d.route_batch_id, d.delivery_address, d.version,
                (SELECT string_agg(external_package_id || '=' || gross_weight_kg::float8, ',' ORDER BY external_package_id) FROM dispatch_packages p WHERE p.dispatch_id = d.dispatch_id) AS packages
           FROM dispatches d JOIN dispatch_statuses s USING (dispatch_status_id) JOIN dispatch_types t USING (dispatch_type_id)
          WHERE d.source_order_ref = $1 AND t.name = 'warehouse_return_pickup'`,
        [complaint.rmaId],
    )) as { dispatch_id: number; status: string; route_batch_id: number | null; delivery_address: string; version: number; packages: string | null }[];

    /** The verdict `request_RMA`, and Inventory receiving the request: from here Inventory answers with what IT holds. */
    const requestAuthorization = async (complaint: Complaint) => {
        await journey.investigate(complaint);
        await publish();
        await journey.decide(complaint, 'request_RMA');
        await publish();
        const request = inventory.requestOf(complaint.complaintId)!;
        expect(request.data).toMatchObject({
            authorizationRequestId: complaint.authorizationRequestId, crmCaseId: complaint.crmCaseId,
            complaintId: complaint.complaintId, dispatchId: complaint.dispatchId, salesOrderId: complaint.deliveryRef,
        });
        // Inventory answers with the id it read from the request, not with the one the coordinator saw.
        complaint.authorizationRequestId = request.data.authorizationRequestId as string;
        inventory.assignRma(complaint.authorizationRequestId, complaint.rmaId);
        return request;
    };

    /** Inventory approves: the only thing that creates the stop. */
    const approve = async (complaint: Complaint) => {
        expect(await stopsOf(complaint)).toEqual([]);
        const envelope = journey.approval(complaint);
        inventory.decide({ kind: 'approved', rmaId: complaint.rmaId, recordVersion: 1 });
        await journey.deliver(REQUESTED, envelope);
        const stops = await stopsOf(complaint);
        expect(stops).toHaveLength(1);
        complaint.pickupDispatchId = stops[0]!.dispatch_id;
        journey.track(complaint.pickupDispatchId);
        await publish();
        return envelope;
    };

    /** A later version of the same RMA with corrected instructions. */
    const instruction = (complaint: Complaint, recordVersion: number, weightKg: number, line?: string) => {
        const envelope = journey.approval(complaint, recordVersion);
        const data = envelope.data as { pickupAddress: { line: string }; packages: { grossWeightKg: number }[] };
        data.packages[0]!.grossWeightKg = weightKg;
        if (line) data.pickupAddress.line = line;
        inventory.decide({ kind: 'approved', rmaId: complaint.rmaId, recordVersion });
        return envelope;
    };

    const cancellation = (complaint: Complaint, reasonCode: string, recordVersion: number, cancellationRequestId?: string) => {
        const envelope = journey.cancellation(complaint, reasonCode, recordVersion);
        if (cancellationRequestId) envelope.data.cancellationRequestId = cancellationRequestId;
        return envelope;
    };

    const confirmCancellation = async (complaint: Complaint, reasonCode: string, recordVersion: number) => {
        const envelope = cancellation(complaint, reasonCode, recordVersion, inventory.cancelRequestOf(complaint.rmaId)?.messageId);
        inventory.decide({ kind: 'cancelled', rmaId: complaint.rmaId, recordVersion, reasonCode });
        await journey.deliver(CANCELLED, envelope);
        await publish();
        return envelope;
    };

    const receive = async (complaint: Complaint, result: 'complete' | 'with_differences' | 'rejected') => {
        const envelope = journey.receipt(complaint, result);
        inventory.decide({ kind: 'receipt', rmaId: complaint.rmaId, receiptId: complaint.receiptId!, result });
        await journey.deliver(RECEIPT, envelope);
        await publish();
        return envelope;
    };

    const planAndLeave = async (complaint: Complaint) => {
        await journey.approveRoute(complaint);
        await publish();
        await journey.driveToCustomer(complaint);
        await publish();
    };

    const collectionBody = async (complaint: Complaint) => ({
        eventId: uuidv7(), checklist: { originalPackaging: true, completeParts: true, noMisuseDamage: true },
        photoId: await journey.addEvidence(complaint.pickupDispatchId!, 'photo'),
        signatureId: await journey.addEvidence(complaint.pickupDispatchId!, 'signature'),
        occurredAt: new Date().toISOString(), lat: -12.123456, lng: -63.123456, accuracy: 8,
    });
    const tryCollect = async (complaint: Complaint) =>
        await journey.post(`/dispatches/${complaint.pickupDispatchId}/return-pickup`, await collectionBody(complaint), 'driver');
    const tryArrive = (complaint: Complaint) => journey.post(
        `/dispatches/${complaint.pickupDispatchId}/arrived-at-warehouse`,
        { eventId: uuidv7(), occurredAt: new Date().toISOString(), lat: -12.123456, lng: -63.123456, accuracy: 8 }, 'driver',
    );

    /** The driver finds the customer away: either through the incident or by marking the stop as not delivered. */
    const fail = async (complaint: Complaint, how: 'incident' | 'not_delivered') => {
        if (how === 'incident') {
            const replay = await journey.reportIncident(complaint, 'INC-CUST-ABSENT');
            await publish();
            expect(await replay()).toBe(200);
        } else {
            const body = journey.statusBody('not_delivered');
            for (let attempt = 0; attempt < 2; attempt++) {
                expect((await journey.patch(`/dispatches/${complaint.pickupDispatchId}/status`, body)).status).toBe(200);
            }
            complaint.instants.failed = body.occurredAt;
        }
        await publish();
    };

    const exceptionBody = async (complaint: Complaint, nextStep: 'await_new_instructions' | 'request_cancellation' = 'await_new_instructions') => ({
        eventId: uuidv7(), incidentId: uuidv7(), reasonCode: 'INC-CUST-ABSENT', nextStep,
        items: [{ packageId: `PKG-${complaint.rmaId}`, expectedQuantity: 2, observedQuantity: 1 }],
        evidenceIds: [await journey.addEvidence(complaint.pickupDispatchId!, 'photo')],
        description: journey.private.incidentObservations, occurredAt: new Date().toISOString(),
    });
    const reportException = (complaint: Complaint, body: object) => journey.post(`/dispatches/${complaint.pickupDispatchId}/return-pickup/exception`, body, 'driver');

    const requestCancellation = (complaint: Complaint) =>
        journey.post(`/pickup-orders/${complaint.pickupDispatchId}/cancel-request`, { reason: journey.private.decisionReason });

    const alertsOf = (complaint: Complaint) => db.query(
        `SELECT metadata FROM dispatch_events WHERE dispatch_id = $1 AND event_type = 'change_requires_attention' ORDER BY dispatch_event_id`,
        [complaint.pickupDispatchId],
    ) as Promise<{ metadata: Record<string, unknown> }[]>;

    // ---- the verification of a scenario -----------------------------------------------------------------------------

    const settle = async (name: string, complaint: Complaint, expected: Expected) => {
        await publish();
        const final = await finalStateOf(db, complaint, inventory, crm);
        const wanted: ReturnFinalState = {
            dispatch: {
                case: `decided/request_RMA/${expected.authorization}`, pickups: expected.pickups, receipts: expected.receipts ?? [],
                original: UNTOUCHED_ORIGINAL, unsent: 0,
            },
            inventory: {
                authorization: expected.inventory.authorization, rmaId: expected.inventory.withoutRma ? null : complaint.rmaId,
                rmaVersion: expected.inventory.rmaVersion, pickup: expected.inventory.pickup, pickupStatus: expected.inventory.pickupStatus,
                cancellationRequested: expected.inventory.cancellationRequested ?? false, receipt: expected.inventory.receipt ?? null,
            },
            crm: crmHolds(expected.crm),
        };
        expect(final).toEqual(wanted);
        // What both consumers hold is exactly what Despachos queued: nothing missing, nothing invented.
        const queued = await outboxOf(complaint);
        const heard = [...inventory.allMessages(), ...crm.allMessages()].map((message) => message.messageId);
        expect(queued.filter((row) => !heard.includes(row.message_id))).toEqual([]);
        expect(inventory.violations).toEqual([]);
        expect(crm.violations).toEqual([]);
        report.scenarios.push({ name, complaint, final, messages: trail.of(complaint) });
    };

    beforeAll(async () => {
        process.env.OUTBOX_POLL_INTERVAL_MS = '0';
        process.env.DB_LOGS = 'false';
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
        // One server for the whole suite: letting supertest open one per request ends, over so many, in a reused socket hanging up.
        await app.listen(0, '127.0.0.1');
        db = moduleRef.get(DataSource);
        bus = moduleRef.get(MessageBus) as MemoryMessageBusAdapter;
        publisher = moduleRef.get(Publisher);

        journey = new ComplaintJourney(app, db, prefix, RUN, send);
        await journey.setUp();
    }, 90_000);

    afterAll(async () => {
        logs.restore();
        vi.restoreAllMocks();
        if (db?.isInitialized) {
            await db.query(`DROP TRIGGER IF EXISTS trg_e2e_rmaflow_stop ON dispatches`);
            await db.query(`DROP TRIGGER IF EXISTS trg_e2e_rmaflow_receipt ON warehouse_receipts`);
            await db.query(`DROP FUNCTION IF EXISTS fn_e2e_rmaflow_fail()`);
            await journey?.cleanUp();
        }
        await app?.close();
    }, 60_000);

    describe('aprobación, recojo y recepción', () => {
        it.each([
            { result: 'complete' as const, crmStatus: 'receipt_complete', pickup: 'returned_to_warehouse', transfers: [] },
            { result: 'with_differences' as const, crmStatus: 'receipt_with_differences', pickup: 'incident', transfers: ['incident'] },
            { result: 'rejected' as const, crmStatus: 'receipt_rejected', pickup: 'incident', transfers: ['incident'] },
        ])('recepción $result: cierra la logística del recojo, no el caso comercial ni la ruta original', async ({ result, crmStatus, pickup, transfers }) => {
            const complaint = await newComplaint();
            const request = await requestAuthorization(complaint);
            const [delivery] = await db.query(`SELECT delivery_evidence_id AS id FROM delivery_evidences WHERE dispatch_id = $1`, [complaint.dispatchId]);
            expect(request.data.evidenceRefs).toEqual([delivery.id]);
            // The verdict alone creates nothing, and CRM only knows that the authorization is pending.
            expect(await stopsOf(complaint)).toEqual([]);
            expect(crm.current(complaint.crmCaseId)!.status).toBe('authorization_pending');

            const approval = await approve(complaint);
            await repeat(REQUESTED, approval);
            expect(await stopsOf(complaint)).toEqual([expect.objectContaining({ dispatch_id: complaint.pickupDispatchId, status: 'pickup_scheduled', route_batch_id: null })]);

            await planAndLeave(complaint);
            if (result === 'complete') {
                const [departed] = inventory.allMessages().filter((message) => message.type === SHIPMENT_DEPARTED && message.data.salesOrderId === complaint.rmaId);
                if (departed) report.observations.push(`Al iniciar la ruta del recojo, Inventarios también recibe ${SHIPMENT_DEPARTED} con el RMA como salesOrderId (messageId ${departed.messageId}).`);
            }
            const replayCollection = await journey.collect(complaint);
            expect(await replayCollection()).toBe(200);
            await publish();
            await journey.arrive(complaint);
            await publish();
            // Reaching the warehouse is not a receipt: the pickup is still open for Inventory.
            expect((await stopsOf(complaint))[0]!.status).toBe('picked_up_in_transit');
            expect(crm.current(complaint.crmCaseId)!.status).toBe('picked_up');

            const commercial = () => db.query(
                `SELECT investigation_status, verdict, decision_reason, findings, decided_at, decided_by_user_id, assigned_user_id,
                        case_version, intake_status, authorization_status, authorization_decided_at, rma_id
                   FROM delivery_complaint_cases WHERE delivery_complaint_case_id = $1`, [complaint.complaintId],
            );
            const before = await commercial();
            const receipt = await receive(complaint, result);
            await repeat(RECEIPT, receipt);
            await publish();

            await settle(`Aprobación y recepción ${result}`, complaint, {
                authorization: 'approved', pickups: [stop(pickup, true, true, 'closed')], receipts: [`${result}/applied`],
                inventory: {
                    authorization: 'approved', rmaVersion: 1, pickup: ['1:planned', '2:picked_up', '3:arrived'], pickupStatus: 'arrived',
                    receipt: `${complaint.receiptId}:${result}`,
                },
                crm: [...CRM_PLANNED, 'picked_up', crmStatus],
            });
            // The receipt moved the logistics only: the complaint case keeps everything the commercial side decides on.
            expect(await commercial()).toEqual(before);
            expect(inventory.transfersOf(complaint.rmaId).map((message) => message.data.status)).toEqual(transfers);
            // Nothing is told about the original order, and its route was never closed.
            expect(await db.query(`SELECT type FROM outbound_messages WHERE payload->'data'->>'salesOrderId' = $1 AND type <> $2`, [complaint.deliveryRef, AUTHORIZATION_REQUESTED])).toEqual([]);
            expect(await db.query(
                `SELECT 1 FROM route_batch_events WHERE event_type = 'closed' AND route_batch_id = (SELECT route_batch_id FROM dispatches WHERE dispatch_id = $1)`, [complaint.dispatchId],
            )).toEqual([]);
        });

        it('rechazo: guarda la causal, avisa a CRM y no crea parada, ni con la aprobación ni con la recepción que lleguen después', async () => {
            const complaint = await newComplaint();
            await requestAuthorization(complaint);
            const rejection = journey.rejection(complaint, 'OUT_OF_WARRANTY', 2);
            inventory.decide({ kind: 'rejected', authorizationRequestId: complaint.authorizationRequestId!, reasonCode: 'OUT_OF_WARRANTY' });
            await journey.deliver(AUTHORIZATION_REJECTED, rejection);
            await repeat(AUTHORIZATION_REJECTED, rejection);
            // An older decision that arrives late changes nothing.
            await journey.deliver(AUTHORIZATION_REJECTED, journey.rejection(complaint, 'DAMAGE_BY_MISUSE', 1));
            expect(await refused(REQUESTED, journey.approval(complaint, 3))).toEqual(['alreadyRejected']);
            await journey.deliver(RECEIPT, journey.receipt(complaint, 'complete'));
            await publish();

            const [stored] = await db.query(`SELECT authorization_reason_code AS code FROM delivery_complaint_cases WHERE delivery_complaint_case_id = $1`, [complaint.complaintId]);
            expect(stored.code).toBe('OUT_OF_WARRANTY');
            inventory.assignRma(complaint.authorizationRequestId!, complaint.rmaId);
            await settle('Rechazo de la autorización', complaint, {
                authorization: 'rejected', pickups: [], receipts: ['complete/orphan'],
                inventory: { authorization: 'rejected', rmaVersion: 0, pickup: [], pickupStatus: null },
                crm: [...CRM_PENDING, 'authorization_rejected'],
            });
        });

        it('solo una aprobación vigente y correlacionada crea la parada, y dos entregas simultáneas crean una sola', async () => {
            const complaint = await newComplaint();
            await requestAuthorization(complaint);

            const unknown = journey.approval(complaint);
            unknown.data.authorizationRequestId = uuidv7();
            expect(await refused(REQUESTED, unknown)).toEqual(['unknownAuthorization']);
            await journey.deliver(RECEIPT, journey.receipt(complaint, 'complete'));
            expect(await refused(CANCELLED, cancellation(complaint, 'CUSTOMER_WITHDREW', 2))).toHaveLength(1);
            expect(await stopsOf(complaint)).toEqual([]);
            expect((await outboxOf(complaint)).map((row) => row.type).filter((type) => type !== COMPLAINT_UPDATED)).toEqual([AUTHORIZATION_REQUESTED]);

            const approval = journey.approval(complaint);
            inventory.decide({ kind: 'approved', rmaId: complaint.rmaId, recordVersion: 1 });
            const outcomes = await Promise.all([approval, asNewMessage(approval)]
                .map((envelope) => send(REQUESTED, envelope)));
            expect(outcomes).toEqual(['processed', 'processed']);
            const stops = await stopsOf(complaint);
            expect(stops).toHaveLength(1);
            complaint.pickupDispatchId = stops[0]!.dispatch_id;
            journey.track(complaint.pickupDispatchId);

            await settle('Solo la aprobación crea la parada', complaint, {
                authorization: 'approved', pickups: [stop('pickup_scheduled', false, false, null)], receipts: ['complete/orphan'],
                inventory: { authorization: 'approved', rmaVersion: 1, pickup: [], pickupStatus: null },
                crm: CRM_APPROVED,
            });
        });
    });

    describe('fallo por cliente ausente', () => {
        it.each(['incident', 'not_delivered'] as const)('informado como %s: pickup_failed, nunca recogido, y el RMA queda abierto', async (how) => {
            const complaint = await newComplaint();
            await requestAuthorization(complaint);
            await approve(complaint);
            await planAndLeave(complaint);
            await fail(complaint, how);
            const queued = (await outboxOf(complaint)).length;

            const collection = await tryCollect(complaint);
            expect([collection.status, collection.body.error]).toEqual([409, 'DISPATCH_NOT_IN_TRANSIT']);
            const arrival = await tryArrive(complaint);
            expect([arrival.status, arrival.body.error]).toEqual([409, 'DISPATCH_NOT_PICKED_UP']);
            // A receipt of goods that never left the customer is not applied.
            await journey.deliver(RECEIPT, journey.receipt(complaint, 'complete'));
            expect(await outboxOf(complaint)).toHaveLength(queued);

            const reasonCode = how === 'incident' ? 'INC_CUST_ABSENT' : 'PICKUP_NOT_COLLECTED';
            expect(inventory.pickupMessages(complaint.rmaId).at(-1)!.data.reasonCode).toBe(reasonCode);
            // The route of the pickup is not asserted after an incident: today `POST /dispatches/:id/incidents` does not evaluate
            // its closing (the status change `not_delivered` does). It is noted in the report instead of being taken as right.
            const [route] = await db.query(`SELECT b.status FROM dispatches d JOIN route_batches b USING (route_batch_id) WHERE d.dispatch_id = $1`, [complaint.pickupDispatchId]);
            if (how === 'incident' && route.status !== 'closed') {
                report.observations.push(`La incidencia sobre la única parada del lote de recojo lo dejó en ${route.status} (rmaId ${complaint.rmaId}); con not_delivered el lote se cierra.`);
            }
            await settle(`Cliente ausente (${how})`, complaint, {
                authorization: 'approved', receipts: ['complete/orphan'],
                pickups: [stop(how, false, false, how === 'incident' ? expect.any(String) : 'closed')],
                inventory: { authorization: 'approved', rmaVersion: 1, pickup: ['1:planned', '2:pickup_failed'], pickupStatus: 'pickup_failed' },
                crm: [...CRM_PLANNED, 'pickup_failed'],
            });
        });
    });

    describe('diferencia física e instrucción versionada', () => {
        it('la diferencia se informa a Inventarios sin cambiar el estado, y una versión nueva con la parada en curso solo alerta', async () => {
            const complaint = await newComplaint();
            await requestAuthorization(complaint);
            await approve(complaint);
            await planAndLeave(complaint);
            const [original] = await stopsOf(complaint);
            const body = await exceptionBody(complaint);
            const first = await reportException(complaint, body);
            expect(first.status, JSON.stringify(first.body)).toBe(200);
            expect((await reportException(complaint, body)).body.alreadyReported).toBe(true);
            await publish();

            const [exception] = inventory.pickupMessages(complaint.rmaId).filter((message) => message.type === PICKUP_EXCEPTION_REPORTED);
            expect(exception!.data).toMatchObject({
                incidentId: body.incidentId, nextStep: 'await_new_instructions', reasonCode: 'INC_CUST_ABSENT', items: body.items, evidenceRefs: body.evidenceIds,
            });
            expect(await stopsOf(complaint)).toEqual([original]);

            // Inventory answers with a new version of the same RMA, then the broker repeats it, an older one arrives and a newer
            // one asks for exactly the same: one alert, no second stop and nothing overwritten.
            const corrected = instruction(complaint, 2, 1);
            await journey.deliver(REQUESTED, corrected);
            await repeat(REQUESTED, corrected);
            await journey.deliver(REQUESTED, journey.approval(complaint, 1));
            await journey.deliver(REQUESTED, instruction(complaint, 3, 1));

            const alerts = await alertsOf(complaint);
            expect(alerts).toHaveLength(1);
            expect(alerts[0]!.metadata).toMatchObject({ changeType: 'rma_changed', recordVersion: 2, status: 'in_transit', changes: { packages: expect.anything() } });
            expect(await stopsOf(complaint)).toEqual([original]);
            expect(await db.query(`SELECT 1 FROM dispatch_incidents WHERE dispatch_incident_id = $1`, [body.incidentId])).toHaveLength(1);
            expect(await db.query(`SELECT 1 FROM delivery_evidences WHERE delivery_evidence_id = $1`, [body.evidenceIds[0]])).toHaveLength(1);

            await settle('Diferencia física con instrucción versionada (solo alerta)', complaint, {
                authorization: 'approved', pickups: [stop('in_transit', false, false, 'in_execution')],
                inventory: { authorization: 'approved', rmaVersion: 3, pickup: ['1:planned', '2:exception'], pickupStatus: 'planned' },
                crm: CRM_PLANNED,
            });
        });

        it('salida disponible hoy: la diferencia pide cancelar, el repartidor cierra el intento y solo Inventarios cancela', async () => {
            const complaint = await newComplaint();
            await requestAuthorization(complaint);
            await approve(complaint);
            await planAndLeave(complaint);
            expect((await reportException(complaint, await exceptionBody(complaint, 'request_cancellation'))).status).toBe(200);
            await publish();
            // While the driver is with the customer the cancellation cannot be asked yet.
            expect((await requestCancellation(complaint)).status).toBe(409);
            await fail(complaint, 'not_delivered');
            expect((await requestCancellation(complaint)).status).toBe(200);
            await publish();
            expect((await stopsOf(complaint))[0]!.status).toBe('not_delivered');
            await confirmCancellation(complaint, 'ITEMS_MISMATCH', 2);

            await settle('Diferencia física resuelta con cancelación', complaint, {
                authorization: 'cancelled', pickups: [stop('cancelled', false, false, 'closed')],
                inventory: {
                    authorization: 'cancelled', rmaVersion: 2, pickup: ['1:planned', '2:exception', '3:pickup_failed', '4:cancelled'],
                    pickupStatus: 'cancelled', cancellationRequested: true,
                },
                crm: [...CRM_PLANNED, 'pickup_failed', 'pickup_cancelled'],
            });
        });

        describe('con una diferencia abierta que espera instrucción de Inventarios', () => {
            let complaint: Complaint;
            let observed: { collection: number; arrival: number; published: string[] };

            // The preparation fails loudly on its own; only the criterion itself is left to the `it.fails`.
            beforeAll(async () => {
                complaint = await newComplaint();
                await requestAuthorization(complaint);
                await approve(complaint);
                await planAndLeave(complaint);
                expect((await reportException(complaint, await exceptionBody(complaint))).status).toBe(200);
                await publish();
                const before = inventory.pickupMessages(complaint.rmaId).length;
                const collection = await tryCollect(complaint);
                const arrival = await tryArrive(complaint);
                await publish();
                observed = {
                    collection: collection.status, arrival: arrival.status,
                    published: inventory.pickupMessages(complaint.rmaId).slice(before).map((message) => String(message.data.status)),
                };
                report.unmet.push({
                    criterion: 'La discrepancia no avanza hasta la instrucción de Inventarios.',
                    observed: `con la excepción await_new_instructions abierta y sin instrucción, el cobro respondió ${observed.collection} y la llegada ${observed.arrival}; Despachos publicó ${observed.published.join(', ') || 'nada'} (rmaId ${complaint.rmaId}).`,
                });
                report.scenarios.push({
                    name: 'NO SE CUMPLE: la diferencia abierta no bloquea el cobro ni la llegada', complaint,
                    final: await finalStateOf(db, complaint, inventory, crm), messages: trail.of(complaint),
                });
            }, 60_000);

            it.fails('NO SE CUMPLE: el cobro se rechaza hasta que llegue la instrucción', () => {
                expect(observed.collection).not.toBe(200);
            });

            it.fails('NO SE CUMPLE: la llegada al almacén se rechaza hasta que llegue la instrucción', () => {
                expect(observed.arrival).not.toBe(200);
            });

            it.todo('NO SE CUMPLE: la discrepancia no avanza hasta la instrucción versionada de Inventarios (falta el bloqueo en la aplicación)');
        });
    });

});
