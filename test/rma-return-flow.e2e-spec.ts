/**
 * ST-308.5 (ES-308) — Pruebas E2E: demostrar el flujo de devolución de punta a punta, con CRM e Inventarios simulados.
 *
 * Se diferencia de return-pickup.e2e, return-pickup-exception.e2e y pickup-orders.e2e (un endpoint por vez, con el recojo
 * sembrado en el estado que necesitan) y de complaint-updates-crm.e2e (solo lo que oye CRM). Acá cada devolución nace del
 * reclamo de CRM, Inventarios decide únicamente con lo que RECIBE de Despachos, y cada escenario termina contra un estado
 * final resuelto a mano en los tres lados (Despachos, Inventarios simulado y CRM simulado). El despacho reclamado va en una
 * ruta que sigue en ejecución, que no debe cambiar en ningún caso.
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
            const foreign = cancellation(complaint, 'CUSTOMER_WITHDREW', 2);
            foreign.data.authorizationRequestId = uuidv7();
            expect(await refused(CANCELLED, foreign)).toEqual(['unknownAuthorization']);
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

        it('con la diferencia abierta no se cobra el recojo; solo una versión más nueva del RMA lo desbloquea, aunque la parada ya esté en la calle', async () => {
            const complaint = await newComplaint();
            await requestAuthorization(complaint);
            await approve(complaint);
            await planAndLeave(complaint);
            expect((await reportException(complaint, await exceptionBody(complaint))).status).toBe(200);
            await publish();
            const queued = (await outboxOf(complaint)).length;
            const expectBlocked = async () => {
                const collection = await tryCollect(complaint);
                expect([collection.status, collection.body.error]).toEqual([409, 'RETURN_PICKUP_AWAITING_INSTRUCTION']);
            };

            await expectBlocked();
            // The approval already applied, delivered again as a new message, is not an instruction.
            await journey.deliver(REQUESTED, journey.approval(complaint, 1));
            await expectBlocked();
            expect((await stopsOf(complaint))[0]!.status).toBe('in_transit');
            expect(await outboxOf(complaint)).toHaveLength(queued);

            await journey.deliver(REQUESTED, instruction(complaint, 2, 1));
            const collection = await tryCollect(complaint);
            expect(collection.status, JSON.stringify(collection.body)).toBe(200);
            const arrival = await tryArrive(complaint);
            expect(arrival.status, JSON.stringify(arrival.body)).toBe(200);
            await publish();
            await receive(complaint, 'complete');

            await settle('Diferencia abierta: bloquea el cobro hasta la instrucción versionada', complaint, {
                authorization: 'approved', pickups: [stop('returned_to_warehouse', true, true, 'closed')], receipts: ['complete/applied'],
                inventory: {
                    authorization: 'approved', rmaVersion: 2, pickup: ['1:planned', '2:exception', '3:picked_up', '4:arrived'], pickupStatus: 'arrived',
                    receipt: `${complaint.receiptId}:complete`,
                },
                crm: [...CRM_PLANNED, 'picked_up', 'receipt_complete'],
            });
        });

        it('con la diferencia informada después del cobro no se registra la llegada hasta la instrucción; el reintento del cobro sigue respondiendo', async () => {
            const complaint = await newComplaint();
            await requestAuthorization(complaint);
            await approve(complaint);
            await planAndLeave(complaint);
            const body = await collectionBody(complaint);
            const collect = () => journey.post(`/dispatches/${complaint.pickupDispatchId}/return-pickup`, body, 'driver');
            expect((await collect()).status).toBe(200);
            expect((await reportException(complaint, await exceptionBody(complaint))).status).toBe(200);
            await publish();
            const queued = (await outboxOf(complaint)).length;

            // The collection already done is not undone: its retry answers the original result.
            expect((await collect()).status).toBe(200);
            const blocked = await tryArrive(complaint);
            expect([blocked.status, blocked.body.error]).toEqual([409, 'RETURN_PICKUP_AWAITING_INSTRUCTION']);
            expect(await outboxOf(complaint)).toHaveLength(queued);

            await journey.deliver(REQUESTED, instruction(complaint, 2, 1));
            // A new difference after the instruction waits for the next one.
            expect((await reportException(complaint, await exceptionBody(complaint))).status).toBe(200);
            const again = await tryArrive(complaint);
            expect([again.status, again.body.error]).toEqual([409, 'RETURN_PICKUP_AWAITING_INSTRUCTION']);
            await journey.deliver(REQUESTED, instruction(complaint, 3, 1));
            const arrival = await tryArrive(complaint);
            expect(arrival.status, JSON.stringify(arrival.body)).toBe(200);

            await settle('Diferencia después del cobro: bloquea la llegada hasta la instrucción versionada', complaint, {
                authorization: 'approved', pickups: [stop('picked_up_in_transit', true, true, 'in_execution')],
                inventory: {
                    authorization: 'approved', rmaVersion: 3, pickup: ['1:planned', '2:picked_up', '3:exception', '4:exception', '5:arrived'],
                    pickupStatus: 'arrived',
                },
                crm: [...CRM_PLANNED, 'picked_up'],
            });
        });
    });

    describe('inversión y reordenamiento de versiones', () => {
        it.each([[1, 2, 3], [1, 3, 2], [2, 1, 3], [2, 3, 1], [3, 1, 2], [3, 2, 1]])(
            'versiones del RMA en orden %i, %i, %i sobre una parada sin planificar: una sola parada con la versión 3 y la evidencia intacta',
            async (...order) => {
                const complaint = await newComplaint();
                await requestAuthorization(complaint);
                const versions: Record<number, Envelope> = {
                    1: journey.approval(complaint, 1), 2: instruction(complaint, 2, 3, `Calle V2 ${RUN}`), 3: instruction(complaint, 3, 4, `Calle V3 ${RUN}`),
                };
                let evidenceId: string | undefined;
                for (const version of order) {
                    await journey.deliver(REQUESTED, versions[version]!);
                    if (!evidenceId) {
                        complaint.pickupDispatchId = (await stopsOf(complaint))[0]!.dispatch_id;
                        journey.track(complaint.pickupDispatchId);
                        evidenceId = await journey.addEvidence(complaint.pickupDispatchId, 'photo');
                    }
                    await publish();
                }

                expect(await stopsOf(complaint)).toEqual([expect.objectContaining({
                    dispatch_id: complaint.pickupDispatchId, status: 'pickup_scheduled', delivery_address: `Calle V3 ${RUN}`, packages: `PKG-${complaint.rmaId}=4`,
                })]);
                expect(await db.query(`SELECT 1 FROM delivery_evidences WHERE delivery_evidence_id = $1`, [evidenceId])).toHaveLength(1);
                await settle(`Versiones del RMA en orden ${order.join(', ')}`, complaint, {
                    authorization: 'approved', pickups: [stop('pickup_scheduled', false, false, null)],
                    inventory: { authorization: 'approved', rmaVersion: 3, pickup: [], pickupStatus: null },
                    crm: CRM_APPROVED,
                });
            },
        );

        it('una cancelación que se adelanta a su aprobación deja el RMA cancelado, y la aprobación atrasada o una versión mayor no crean parada', async () => {
            const complaint = await newComplaint();
            await requestAuthorization(complaint);
            const early = cancellation(complaint, 'CUSTOMER_WITHDREW', 2);
            inventory.decide({ kind: 'cancelled', rmaId: complaint.rmaId, recordVersion: 2, reasonCode: 'CUSTOMER_WITHDREW' });

            await journey.deliver(CANCELLED, early);
            await repeat(CANCELLED, early);
            expect((await finalStateOf(db, complaint, inventory, crm)).dispatch.case).toBe('decided/request_RMA/cancelled');
            await journey.deliver(REQUESTED, journey.approval(complaint, 1));
            expect(await stopsOf(complaint)).toEqual([]);
            await journey.deliver(REQUESTED, journey.approval(complaint, 3));
            expect(await stopsOf(complaint)).toEqual([]);

            await settle('Cancelación adelantada a su aprobación: el RMA queda cancelado sin parada', complaint, {
                authorization: 'cancelled', pickups: [],
                inventory: { authorization: 'cancelled', rmaVersion: 2, pickup: [], pickupStatus: null },
                crm: ['under_investigation', 'authorization_pending', 'pickup_cancelled'],
            });
        });

        it('una recepción que se adelanta al retiro queda huérfana; la misma versión no la repara y una versión mayor sí; la corrección posterior no retrocede', async () => {
            const complaint = await newComplaint();
            await requestAuthorization(complaint);
            await approve(complaint);
            await planAndLeave(complaint);
            const early = journey.receipt(complaint, 'complete');
            await journey.deliver(RECEIPT, early);
            expect((await stopsOf(complaint))[0]!.status).toBe('in_transit');
            await journey.collect(complaint);
            await publish();
            await journey.deliver(RECEIPT, asNewMessage(early));
            expect((await stopsOf(complaint))[0]!.status).toBe('picked_up_in_transit');
            expect(crm.current(complaint.crmCaseId)!.status).toBe('picked_up');

            const newer = journey.receipt(complaint, 'complete');
            newer.data.recordVersion = 2;
            inventory.decide({ kind: 'receipt', rmaId: complaint.rmaId, receiptId: complaint.receiptId!, result: 'complete' });
            await journey.deliver(RECEIPT, newer);
            await publish();
            const correction = journey.receipt(complaint, 'rejected');
            correction.data.recordVersion = 3;
            await journey.deliver(RECEIPT, correction);
            await journey.deliver(RECEIPT, asNewMessage(early));

            await settle('Recepción adelantada y corrección posterior', complaint, {
                authorization: 'approved', pickups: [stop('returned_to_warehouse', true, false, 'closed')],
                // The correction updates the receipt for the coordinator to review; the pickup and CRM do not move back.
                receipts: ['rejected/applied'],
                inventory: {
                    authorization: 'approved', rmaVersion: 1, pickup: ['1:planned', '2:picked_up'], pickupStatus: 'picked_up',
                    receipt: `${complaint.receiptId}:complete`,
                },
                crm: [...CRM_PLANNED, 'picked_up', 'receipt_complete'],
            });
        });
    });

    describe('cancelación solicitada y confirmada', () => {
        it('antes de la ruta: la solicitud no cancela nada y solo la confirmación correlacionada cancela la parada', async () => {
            const complaint = await newComplaint();
            await requestAuthorization(complaint);
            await approve(complaint);
            const [before] = await stopsOf(complaint);
            const evidenceId = await journey.addEvidence(complaint.pickupDispatchId!, 'photo');
            const direct = await journey.patch(`/pickup-orders/${complaint.pickupDispatchId}/cancel`, { reason: 'e2e' }, 'coordinator');
            expect([direct.status, direct.body.error]).toEqual([409, 'RMA_CANCELLATION_REQUIRES_INVENTORY']);

            const first = await requestCancellation(complaint);
            expect(first.status, JSON.stringify(first.body)).toBe(200);
            const second = await requestCancellation(complaint);
            expect(second.body).toMatchObject({ cancellationRequestId: first.body.cancellationRequestId, alreadyRequested: true });
            await publish();
            const request = inventory.cancelRequestOf(complaint.rmaId)!;
            expect(request.messageId).toBe(first.body.cancellationRequestId);
            expect(request.data).toMatchObject({ pickupDispatchId: complaint.pickupDispatchId, reasonCode: 'COORD_CANCELLED' });
            expect(await stopsOf(complaint)).toEqual([before]);
            expect((await finalStateOf(db, complaint, inventory, crm)).dispatch.case).toBe('decided/request_RMA/cancel_pending');
            expect(crm.current(complaint.crmCaseId)!.status).toBe('authorization_approved');

            // A confirmation of some other request does not cancel this one.
            expect(await refused(CANCELLED, cancellation(complaint, 'COORD_CANCELLED', 2, uuidv7()))).toHaveLength(1);
            expect(await stopsOf(complaint)).toEqual([before]);

            const confirmation = await confirmCancellation(complaint, 'COORD_CANCELLED', 2);
            await repeat(CANCELLED, confirmation);
            await journey.deliver(REQUESTED, journey.approval(complaint, 3));
            expect(await db.query(`SELECT 1 FROM delivery_evidences WHERE delivery_evidence_id = $1`, [evidenceId])).toHaveLength(1);

            await settle('Cancelación solicitada y confirmada antes de la ruta', complaint, {
                authorization: 'cancelled', pickups: [stop('cancelled', false, false, null)],
                inventory: { authorization: 'cancelled', rmaVersion: 2, pickup: ['1:cancelled'], pickupStatus: 'cancelled', cancellationRequested: true },
                crm: [...CRM_APPROVED, 'pickup_cancelled'],
            });
        });

        const askWithTheRouteApproved = async () => {
            const complaint = await newComplaint();
            await requestAuthorization(complaint);
            await approve(complaint);
            await journey.approveRoute(complaint);
            await publish();
            expect((await requestCancellation(complaint)).status).toBe(200);
            await publish();
            expect((await stopsOf(complaint))[0]!.status).toBe('assigned');
            await journey.driveToCustomer(complaint);
            await publish();
            return complaint;
        };

        it('pendiente y el recojo sale bien: sigue hasta la recepción, CRM se entera de cada paso y el caso queda cancel_pending', async () => {
            const complaint = await askWithTheRouteApproved();
            await journey.collect(complaint);
            await publish();
            await journey.arrive(complaint);
            await publish();
            await receive(complaint, 'complete');

            await settle('Cancelación pendiente y recojo completado', complaint, {
                authorization: 'cancel_pending', pickups: [stop('returned_to_warehouse', true, true, 'closed')], receipts: ['complete/applied'],
                inventory: {
                    authorization: 'approved', rmaVersion: 1, pickup: ['1:planned', '2:picked_up', '3:arrived'], pickupStatus: 'arrived',
                    cancellationRequested: true, receipt: `${complaint.receiptId}:complete`,
                },
                crm: [...CRM_PLANNED, 'picked_up', 'receipt_complete'],
            });
        });

        it.each(['incident', 'not_delivered'] as const)('pendiente y el recojo falla (%s): al confirmar, la parada se cancela y su lote se cierra', async (how) => {
            const complaint = await askWithTheRouteApproved();
            await fail(complaint, how);
            expect((await stopsOf(complaint))[0]!.status).toBe(how);
            await confirmCancellation(complaint, 'COORD_CANCELLED', 2);

            await settle(`Cancelación pendiente y recojo fallido (${how})`, complaint, {
                authorization: 'cancelled', pickups: [stop('cancelled', false, false, 'closed')],
                inventory: {
                    authorization: 'cancelled', rmaVersion: 2, pickup: ['1:planned', '2:pickup_failed', '3:cancelled'],
                    pickupStatus: 'cancelled', cancellationRequested: true,
                },
                crm: [...CRM_PLANNED, 'pickup_failed', 'pickup_cancelled'],
            });
        });

        it('confirmada con el repartidor en la puerta: la parada en curso no se toca y se alerta al coordinador', async () => {
            const complaint = await newComplaint();
            await requestAuthorization(complaint);
            await approve(complaint);
            await planAndLeave(complaint);
            const [before] = await stopsOf(complaint);
            await confirmCancellation(complaint, 'CUSTOMER_WITHDREW', 2);

            expect(await stopsOf(complaint)).toEqual([before]);
            expect((await alertsOf(complaint)).map((alert) => alert.metadata.changeType)).toEqual(['rma_cancelled']);
            await settle('Cancelación de Inventarios con la parada en curso', complaint, {
                authorization: 'cancelled', pickups: [stop('in_transit', false, false, 'in_execution')],
                inventory: { authorization: 'cancelled', rmaVersion: 2, pickup: ['1:planned'], pickupStatus: 'planned' },
                crm: [...CRM_PLANNED, 'pickup_cancelled'],
            });
        });
    });

    describe('caída del bus, reintentos y duplicados', () => {
        /** The whole return, running `afterStep` after each change. */
        const walk = async (complaint: Complaint, afterStep: () => Promise<unknown>) => {
            await journey.investigate(complaint);
            await journey.decide(complaint, 'request_RMA');
            await afterStep();
            // Inventory cannot have heard the request yet if the broker is down: it answers when its own copy arrives.
            await journey.deliver(REQUESTED, journey.approval(complaint));
            const [created] = await stopsOf(complaint);
            complaint.pickupDispatchId = created!.dispatch_id;
            journey.track(created!.dispatch_id);
            await afterStep();
            await journey.approveRoute(complaint);
            await afterStep();
            await journey.driveToCustomer(complaint);
            await journey.collect(complaint);
            await afterStep();
            await journey.arrive(complaint);
            await afterStep();
            await journey.deliver(RECEIPT, journey.receipt(complaint, 'complete'));
            await afterStep();
        };
        /** What Inventory learns once its request arrives: its own RMA id and what it had already decided. */
        const inventoryCatchesUp = (complaint: Complaint) => {
            inventory.assignRma(complaint.authorizationRequestId!, complaint.rmaId);
            inventory.decide({ kind: 'approved', rmaId: complaint.rmaId, recordVersion: 1 });
            inventory.decide({ kind: 'receipt', rmaId: complaint.rmaId, receiptId: complaint.receiptId!, result: 'complete' });
        };
        const completed = (complaint: Complaint): Expected => ({
            authorization: 'approved', pickups: [stop('returned_to_warehouse', true, true, 'closed')], receipts: ['complete/applied'],
            inventory: {
                authorization: 'approved', rmaVersion: 1, pickup: ['1:planned', '2:picked_up', '3:arrived'], pickupStatus: 'arrived',
                receipt: `${complaint.receiptId}:complete`,
            },
            crm: [...CRM_PLANNED, 'picked_up', 'receipt_complete'],
        });
        /** Hands the two simulators the messages of one return in the order the test chose, keeping what Inventory needs first. */
        const requestFirst = <T extends { type: string }>(rows: T[]) => [
            ...rows.filter((row) => row.type === AUTHORIZATION_REQUESTED), ...rows.filter((row) => row.type !== AUTHORIZATION_REQUESTED),
        ];

        it('caída durante toda la devolución: el negocio no espera, todo queda pendiente con reintentos y al volver ambos simuladores reconstruyen la historia', async () => {
            const complaint = await newComplaint();
            const fault = brokerFault(() => ({ error: unavailable() }));
            const attempt = async () => {
                await makeDue((await outboxOf(complaint)).map((row) => row.message_id));
                await publish();
            };
            try {
                await walk(complaint, attempt);
                expect((await stopsOf(complaint))[0]!.status).toBe('returned_to_warehouse');
                await attempt();
                const rows = await outboxOf(complaint);
                // 6 updates for CRM, the authorization request, 3 states of the pickup and the departure of its route.
                expect(rows).toHaveLength(11);
                expect(rows.filter((row) => row.status !== 'pending' || row.attempts < 2 || row.last_error !== '14 UNAVAILABLE: e2e broker down')).toEqual([]);
                expect(inventory.stateOf(complaint.complaintId)).toBeNull();
                expect(crm.timeline(complaint.crmCaseId)).toEqual([]);
            } finally {
                fault.mockRestore();
            }

            // Inventory gets its request first, as it would have to in order to answer.
            const pending = requestFirst(await outboxOf(complaint));
            await makeDue([pending[0]!.message_id]);
            await db.query(`UPDATE outbound_messages SET next_attempt_at = NOW() + INTERVAL '1 hour' WHERE message_id = ANY($1::uuid[])`, [pending.slice(1).map((row) => row.message_id)]);
            await publish();
            inventoryCatchesUp(complaint);
            await makeDue(pending.map((row) => row.message_id));
            await publish();
            const published = bus.published.length;
            await publish();
            expect(bus.published).toHaveLength(published);

            await settle('Caída del bus durante toda la devolución', complaint, completed(complaint));
        });

        it('reintentos que invierten el orden de salida: ningún simulador retrocede y la historia queda completa', async () => {
            const complaint = await newComplaint();
            const fault = brokerFault(() => ({ error: unavailable() }));
            try {
                await walk(complaint, publish);
            } finally {
                fault.mockRestore();
            }
            const rows = await outboxOf(complaint);
            const [request, ...rest] = requestFirst(rows);
            await db.query(`UPDATE outbound_messages SET next_attempt_at = NOW() + INTERVAL '1 hour' WHERE message_id = ANY($1::uuid[])`, [rows.map((row) => row.message_id)]);
            await makeDue([request!.message_id]);
            await publish();
            inventoryCatchesUp(complaint);
            const arrivalsBefore = inventory.arrivals.length;
            const seen: string[] = [];
            for (const row of [...rest].reverse()) {
                await makeDue([row.message_id]);
                await publish();
                const inForce = inventory.stateOf(complaint.complaintId)!.pickupStatus;
                if (row.type === PICKUP_STATUS_CHANGED) seen.push(inForce!);
            }

            // The latest state arrived first and stays: the older ones are kept as history only.
            expect(seen).toEqual(['arrived', 'arrived', 'arrived']);
            expect(inventory.arrivals.slice(arrivalsBefore).filter((a) => a.topic === PICKUP_STATUS_CHANGED).map((a) => a.outcome)).toEqual(['applied', 'stale', 'stale']);
            expect(crm.appliedHistory(complaint.crmCaseId).map((data) => data.recordVersion)).toEqual([6]);
            await settle('Mensajes salientes en orden inverso', complaint, completed(complaint));
        });

        it('confirmaciones perdidas: cada mensaje llega dos veces con el mismo messageId y se aplica una sola vez', async () => {
            const complaint = await newComplaint();
            const lost = new Set<string>();
            const fault = brokerFault((data, topic) => {
                const key = `${topic}:${data.crmCaseId ?? data.rmaId}:${data.recordVersion ?? ''}`;
                if (lost.has(key)) return undefined;
                lost.add(key);
                return { error: unavailable(), delivered: true };
            });
            const arrivalsBefore = inventory.arrivals.length;
            try {
                await walk(complaint, async () => {
                    await publish();
                    if (inventory.requestOf(complaint.complaintId) && !inventory.stateOf(complaint.complaintId)!.rmaId) {
                        inventory.assignRma(complaint.authorizationRequestId!, complaint.rmaId);
                    }
                    await makeDue((await outboxOf(complaint)).map((row) => row.message_id));
                    await publish();
                });
            } finally {
                fault.mockRestore();
            }
            inventory.decide({ kind: 'approved', rmaId: complaint.rmaId, recordVersion: 1 });
            inventory.decide({ kind: 'receipt', rmaId: complaint.rmaId, receiptId: complaint.receiptId!, result: 'complete' });

            // How messages interleave depends on where the publisher cuts a round; what each one went through does not.
            const perMessage = (arrivals: { messageId: string; outcome: string }[]) => {
                const grouped = new Map<string, string[]>();
                for (const { messageId, outcome } of arrivals) grouped.set(messageId, [...(grouped.get(messageId) ?? []), outcome]);
                return [...grouped.values()];
            };
            // The authorization request, the three states of the pickup and the departure of its route.
            expect(perMessage(inventory.arrivals.slice(arrivalsBefore))).toEqual(Array(5).fill(['applied', 'duplicate']));
            expect(crm.arrivals(complaint.crmCaseId).map((a) => `${a.recordVersion}:${a.outcome}`).sort())
                .toEqual([1, 2, 3, 4, 5, 6].flatMap((version) => [`${version}:applied`, `${version}:duplicate`]));
            await settle('Confirmaciones perdidas del broker', complaint, completed(complaint));
        });

        it('un fallo al procesar la aprobación o la recepción no deja nada a medias y la reentrega la aplica una sola vez', async () => {
            const complaint = await newComplaint();
            await requestAuthorization(complaint);
            await db.query(`CREATE FUNCTION fn_e2e_rmaflow_fail() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'e2e: transient failure'; END; $$ LANGUAGE plpgsql`);
            const failingOnce = async (table: string, trigger: string, condition: string, topic: string, envelope: Envelope) => {
                await db.query(`CREATE TRIGGER ${trigger} BEFORE INSERT ON ${table} FOR EACH ROW WHEN (${condition}) EXECUTE FUNCTION fn_e2e_rmaflow_fail()`);
                const queued = await outboxOf(complaint);
                const errors = bus.handlerErrors.length;
                try {
                    expect(await send(topic, envelope)).toBeNull();
                } finally {
                    await db.query(`DROP TRIGGER ${trigger} ON ${table}`);
                }
                expect(bus.handlerErrors).toHaveLength(errors + 1);
                expect(await journey.receiptStatus(envelope.messageId)).toBeNull();
                expect(await outboxOf(complaint)).toEqual(queued);
            };

            const approval = journey.approval(complaint);
            await failingOnce('dispatches', 'trg_e2e_rmaflow_stop', `NEW.source_order_ref = '${complaint.rmaId}'`, REQUESTED, approval);
            expect(await stopsOf(complaint)).toEqual([]);
            expect((await finalStateOf(db, complaint, inventory, crm)).dispatch.case).toBe('decided/request_RMA/-');
            inventory.decide({ kind: 'approved', rmaId: complaint.rmaId, recordVersion: 1 });
            await journey.deliver(REQUESTED, approval);
            const [created] = await stopsOf(complaint);
            complaint.pickupDispatchId = created!.dispatch_id;
            journey.track(created!.dispatch_id);
            await planAndLeave(complaint);
            await journey.collect(complaint);
            await publish();
            await journey.arrive(complaint);
            await publish();

            const receipt = journey.receipt(complaint, 'complete');
            await failingOnce('warehouse_receipts', 'trg_e2e_rmaflow_receipt', `NEW.reference_id = '${complaint.rmaId}'`, RECEIPT, receipt);
            expect((await stopsOf(complaint))[0]!.status).toBe('picked_up_in_transit');
            inventory.decide({ kind: 'receipt', rmaId: complaint.rmaId, receiptId: complaint.receiptId!, result: 'complete' });
            await journey.deliver(RECEIPT, receipt);
            await db.query(`DROP FUNCTION fn_e2e_rmaflow_fail()`);

            await settle('Fallo transitorio y reintento de entrada', complaint, completed(complaint));
        });
    });

    describe('contrato, privacidad y reporte de ejecución', () => {
        it('Inventarios recibió todos los mensajes de la devolución, todos dentro de contrato y sin correlaciones incoherentes', () => {
            expect(inventory.violations).toEqual([]);
            expect(crm.violations).toEqual([]);
            expect([...new Set(inventory.allMessages().map((message) => message.type))].sort()).toEqual([...INVENTORY_SUBSCRIPTIONS].sort());
            expect([...new Set(inventory.allMessages().filter((m) => m.type === PICKUP_STATUS_CHANGED).map((m) => m.data.status))].sort())
                .toEqual(['arrived', 'cancelled', 'picked_up', 'pickup_failed', 'planned']);
            expect(inventory.allMessages().some((message) => message.type === CANCEL_REQUESTED)).toBe(true);
        });

        it('lo que sale hacia Inventarios y lo que escriben los logs no lleva datos personales, textos libres, evidencia ni secretos', () => {
            // By contract the authorization request does carry the cause of the verdict and the affected items, and the generic
            // status of a receipt with differences sends Inventory back the detail of the items it reported itself.
            const { decisionReason, affectedItem, itemNotes, ...personal } = journey.private;
            const forbidden = [...Object.values(personal), ...journey.secrets, '71111999', '72222888', '-12.123456', '-63.123456', 'http'];
            const of = (type: string, wanted: boolean) => toInventory.filter((raw) => (JSON.parse(raw).type === type) === wanted).join('\n');
            const others = of(TRANSFER_STATUS_CHANGED, false);
            expect(others.length).toBeGreaterThan(5_000);
            expect(leaksIn(others, [...forbidden, itemNotes])).toEqual([]);
            expect(of(TRANSFER_STATUS_CHANGED, true).length).toBeGreaterThan(0);
            expect(leaksIn(of(TRANSFER_STATUS_CHANGED, true), [...forbidden, decisionReason])).toEqual([]);
            // The verdict travels only in the request: neither the cancellation nor the pickup messages repeat it, and the
            // reason the coordinator typed to ask for a cancellation stays in Despachos.
            expect(leaksIn(of(AUTHORIZATION_REQUESTED, false), [decisionReason])).toEqual([]);
            expect(leaksIn(toInventory.filter((raw) => ![AUTHORIZATION_REQUESTED, TRANSFER_STATUS_CHANGED].includes(JSON.parse(raw).type)).join('\n'), [affectedItem])).toEqual([]);
            expect(logs.text()).toContain(RUN);
            expect(leaksIn(logs.text(), [...Object.values(journey.private), ...journey.secrets, '71111999', '72222888'])).toEqual([]);
        });

        it('el reporte correlaciona cada mensaje con sus IDs, trae el estado final de los tres lados, sin datos privados', () => {
            const text = report.render('Devolución de punta a punta (bus en memoria)', RUN);
            const path = report.write('rma-return-flow.md', text);

            expect(report.scenarios).toHaveLength(28);
            for (const scenario of report.scenarios) {
                const { complaint, messages } = scenario;
                const topics = messages.map((message) => message.topic);
                expect(topics, scenario.name).toEqual(expect.arrayContaining(['crm.delivery_complaint.opened', AUTHORIZATION_REQUESTED, COMPLAINT_UPDATED]));
                for (const id of [complaint.crmCaseId, complaint.authorizationRequestId!, String(complaint.complaintId)]) expect(text).toContain(id);
                expect(messages.every((message) => message.messageId !== '' && message.outcome !== ''), scenario.name).toBe(true);
            }
            expect(leaksIn(text, [...Object.values(journey.private), ...journey.secrets, '71111999', '72222888', '-12.123456', '-63.123456'])).toEqual([]);
            if (path) process.stdout.write(`Reporte de la devolución: ${path}\n`);
        });
    });
});
