import { randomUUID } from 'node:crypto';
import type { INestApplication, LoggerService } from '@nestjs/common';
import request from 'supertest';
import type { DataSource } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';
import { expect, vi } from 'vitest';
import { hashPassword } from '../../src/shared/utils/crypto.util.js';
import { withEventPurge } from './purge-append-only-events.js';

/**
 * Walks a complaint from the message of CRM to the receipt of the warehouse the way the real actors do it: CRM and
 * Inventory only send messages (through `send`, which each suite wires to its broker), the coordinator and the driver only
 * call endpoints. The only rows inserted by hand are what other flows produce before this one starts: the delivered
 * dispatch, the route batch the planner proposes for a pickup, and the evidence files the app uploads.
 */
/** Resolves with what the pipeline did when the transport is synchronous (memory bus), or with nothing over a real broker. */
export type Send = (topic: string, envelope: Envelope) => Promise<string | null | void>;

export interface Envelope {
    messageId: string;
    type: string;
    schemaVersion: number;
    source: 'crm' | 'inventory';
    occurredAt: string;
    data: Record<string, unknown>;
}

export interface Complaint {
    key: number;
    crmCaseId: string;
    complaintId: number;
    dispatchId: number;
    caseVersion: number;
    deliveryRef: string;
    trackingCode: string;
    rmaId: string;
    authorizationRequestId?: string;
    pickupDispatchId?: number;
    routeBatchId?: number;
    receiptId?: string;
    /** Instants of the facts that arrive with their own date, to check `changedAt` against them. */
    instants: Partial<Record<'approved' | 'rejected' | 'cancelled' | 'collected' | 'failed' | 'received', string>>;
}

const PASSWORD = 'E2eTest1234';
const WAIT_MS = 45_000;

export const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

export async function until<T>(read: () => Promise<T> | T, done: (value: T) => boolean, what: string, timeoutMs = WAIT_MS): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const value = await read();
        if (done(value)) return value;
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
        await sleep(100);
    }
}

/** An instant in the past without milliseconds ambiguity, as another service or the phone of the driver would send it. */
const secondsAgo = (seconds: number) => new Date(Math.floor(Date.now() / 1000 - seconds) * 1000).toISOString();

/**
 * Personal data, free texts, commercial data, evidence and secrets planted in every input of the journey. All of them
 * carry the tag of the run, so a leak cannot be confused with anything else in the database or in the logs.
 */
export function privateValues(tag: string) {
    return {
        deliveryContact: `Cliente Privado ${tag}`,
        deliveryPhone: '+591 71111999',
        deliveryAddress: `Calle Secreta ${tag} 123`,
        pickupContact: `Maria Reservada ${tag}`,
        pickupPhone: '+59172222888',
        pickupEmail: `privado.${tag.toLowerCase()}@example.test`,
        pickupAddress: `Pasaje Oculto ${tag} 45`,
        pickupReference: `Porton rojo ${tag}`,
        returnReason: `Falla descrita por el cliente ${tag}`,
        decisionReason: `Motivo interno del dictamen ${tag}`,
        findings: `Hallazgos reservados de la investigacion ${tag}`,
        affectedItem: `SKU-COMERCIAL-${tag}`,
        evidenceUrl: `https://storage.example.test/private/${tag}`,
        receiverName: `Receptor Privado ${tag}`,
        receiverDocument: `CI-9988-${tag}`,
        incidentObservations: `El cliente ${tag} no estaba y dejo su telefono`,
        checklistObservations: `Pantalla rayada segun ${tag}`,
        receiptNotes: `Nota interna de almacen ${tag}`,
        itemNotes: `Detalle de la caja ${tag}`,
    };
}

export class ComplaintJourney {
    readonly private: ReturnType<typeof privateValues>;
    readonly crmPrefix: string;
    /** Every secret that exists only once the journey runs: tokens, password and tracking tokens. */
    readonly secrets: string[] = [PASSWORD];
    readonly tokens: Record<string, string> = {};
    readonly users: Record<string, number> = {};
    private readonly inboundIds: string[] = [];
    private readonly dispatchIds: number[] = [];
    private readonly batchIds: number[] = [];
    private readonly vehicleIds: number[] = [];
    private zoneId = 0;
    private sequence = 0;
    private readonly userPrefix: string;

    constructor(
        private readonly app: INestApplication,
        private readonly db: DataSource,
        private readonly prefix: string,
        readonly tag: string,
        private readonly send: Send,
    ) {
        this.private = privateValues(tag);
        this.crmPrefix = `CRM-${tag}-`;
        this.userPrefix = `e2e_crmupd_${tag.toLowerCase()}_`;
    }

    // ---- actors -----------------------------------------------------------------------------------------------------

    async setUp(): Promise<void> {
        const passwordHash = await hashPassword(PASSWORD);
        for (const role of ['coordinator', 'supervisor', 'driver']) {
            const username = `${this.userPrefix}${role}`;
            const [{ user_id }] = await this.db.query(
                `INSERT INTO users (role_id, full_name, username, password_hash, requires_pwd_change, active)
                 VALUES ((SELECT role_id FROM roles WHERE name = $1), $2, $3, $4, FALSE, TRUE) RETURNING user_id`,
                [role, `E2E CRM updates ${role}`, username, passwordHash],
            );
            this.users[role] = Number(user_id);
            const login = await this.post('/auth/login', { username, password: PASSWORD }, null);
            expect(login.status).toBe(200);
            this.tokens[role] = login.body.accessToken as string;
            this.secrets.push(login.body.accessToken as string, login.body.refreshToken as string, passwordHash);
        }
        // A zone far from any real one: the pickups of this run fall in it and nowhere else.
        const [{ delivery_zone_id }] = await this.db.query(
            `INSERT INTO delivery_zones (code, name, estimated_time_min, boundary) VALUES ($1, $2, 30, $3::polygon) RETURNING delivery_zone_id`,
            [`Z${this.tag}`.slice(0, 20), `E2E CRM updates ${this.tag}`, '((-63.2,-12.2),(-63.0,-12.2),(-63.0,-12.0),(-63.2,-12.0))'],
        );
        this.zoneId = Number(delivery_zone_id);
    }

    post(path: string, body: object, role: string | null = 'coordinator') {
        const call = request(this.app.getHttpServer()).post(`/${this.prefix}${path}`);
        return (role ? call.set('Authorization', `Bearer ${this.tokens[role]}`) : call).send(body);
    }

    patch(path: string, body: object, role = 'driver') {
        return request(this.app.getHttpServer()).patch(`/${this.prefix}${path}`).set('Authorization', `Bearer ${this.tokens[role]}`).send(body);
    }

    /** A dispatch a suite found by itself (the pickup of an RMA it approved by hand), so the cleanup removes it. */
    track(dispatchId: number): void {
        this.dispatchIds.push(dispatchId);
    }

    /**
     * Puts the delivered dispatch of a complaint on a route that is still running, with another stop left to deliver: the
     * complaint and its return must not wait for that route, nor close it.
     */
    async putOnRunningRoute(complaint: Complaint): Promise<{ routeBatchId: number; openDispatchId: number }> {
        const username = `${this.userPrefix}route_${complaint.key}`;
        const [{ user_id }] = await this.db.query(
            `INSERT INTO users (role_id, full_name, username, password_hash, requires_pwd_change, active)
             VALUES ((SELECT role_id FROM roles WHERE name = 'driver'), 'E2E running route', $1, 'not-a-login', FALSE, TRUE)
             RETURNING user_id`,
            [username],
        );
        const [{ route_batch_id }] = await this.db.query(
            `INSERT INTO route_batches (status, driver_id, shift_date, delivery_zone_id)
             VALUES ('in_execution', $1, DATE '2043-04-01', $2) RETURNING route_batch_id`,
            [user_id, this.zoneId],
        );
        const routeBatchId = Number(route_batch_id);
        this.batchIds.push(routeBatchId);
        await this.db.query(`UPDATE dispatches SET route_batch_id = $2, sequence_order = 1 WHERE dispatch_id = $1`, [complaint.dispatchId, routeBatchId]);
        const [open] = await this.db.query(
            `INSERT INTO dispatches (dispatch_type_id, dispatch_status_id, source_order_ref, delivery_address, tracking_code, route_batch_id, sequence_order)
             VALUES ((SELECT dispatch_type_id FROM dispatch_types WHERE name = 'delivery'),
                     (SELECT dispatch_status_id FROM dispatch_statuses WHERE name = 'assigned'),
                     $1, $2, next_tracking_code(), $3, 2) RETURNING dispatch_id`,
            [`SO-${this.tag}-${complaint.key}-OPEN`, this.private.deliveryAddress, routeBatchId],
        );
        const openDispatchId = Number(open.dispatch_id);
        this.dispatchIds.push(openDispatchId);
        return { routeBatchId, openDispatchId };
    }

    // ---- messages of CRM and Inventory ------------------------------------------------------------------------------

    envelope(type: string, source: 'crm' | 'inventory', schemaVersion: number, data: Record<string, unknown>): Envelope {
        const messageId = uuidv7();
        this.inboundIds.push(messageId);
        return { messageId, type, source, schemaVersion, occurredAt: new Date().toISOString(), data };
    }

    async receiptStatus(messageId: string): Promise<string | null> {
        return ((await this.db.query(`SELECT status FROM inbound_messages WHERE message_id = $1`, [messageId]))[0]?.status ?? null) as string | null;
    }

    /** Sends and waits until Dispatch has finished with it, whatever the transport. */
    async deliver(topic: string, envelope: Envelope, expected: 'processed' | 'rejected' = 'processed'): Promise<Envelope> {
        const outcome = await this.send(topic, envelope);
        if (typeof outcome === 'string' || outcome === null) {
            expect(outcome, `${topic} ${envelope.messageId}`).toBe(expected);
            return envelope;
        }
        await until(() => this.receiptStatus(envelope.messageId), (status) => status !== null, `the receipt of ${topic} ${envelope.messageId}`);
        expect(await this.receiptStatus(envelope.messageId)).toBe(expected);
        return envelope;
    }

    /** CRM opens a complaint over a dispatch that was already delivered. */
    async open(): Promise<Complaint> {
        const key = ++this.sequence;
        const deliveryRef = `SO-${this.tag}-${key}`;
        const trackingToken = randomUUID();
        const [delivered] = await this.db.query(
            `INSERT INTO dispatches (dispatch_type_id, dispatch_status_id, source_order_ref, delivery_address, contact_name,
                    contact_phone, contact_email, tracking_code, tracking_token, closed_at, shipment_ready)
             VALUES ((SELECT dispatch_type_id FROM dispatch_types WHERE name = 'delivery'),
                     (SELECT dispatch_status_id FROM dispatch_statuses WHERE name = 'delivered'),
                     $1, $2, $3, $4, $5, next_tracking_code(), $6, NOW(), TRUE)
             RETURNING dispatch_id, tracking_code`,
            [deliveryRef, this.private.deliveryAddress, this.private.deliveryContact, this.private.deliveryPhone, this.private.pickupEmail, trackingToken],
        );
        const dispatchId = Number(delivered.dispatch_id);
        this.dispatchIds.push(dispatchId);
        this.secrets.push(trackingToken);
        await this.addEvidence(dispatchId, 'photo');

        const crmCaseId = `${this.crmPrefix}${key}`;
        const complaint: Complaint = {
            key, crmCaseId, complaintId: 0, dispatchId, caseVersion: 1, deliveryRef,
            trackingCode: delivered.tracking_code as string, rmaId: `RMA-${this.tag}-${key}`, instants: {},
        };
        await this.crmSends(complaint, 1);
        const [row] = await this.db.query(`SELECT delivery_complaint_case_id AS id FROM delivery_complaint_cases WHERE crm_case_id = $1`, [crmCaseId]);
        complaint.complaintId = Number(row.id);
        return complaint;
    }

    /** A message of CRM about the case with the given `caseVersion`; a newer one raises the version Dispatch holds. */
    async crmSends(complaint: Complaint, caseVersion: number): Promise<Envelope> {
        const envelope = await this.deliver('crm.delivery_complaint.opened', this.envelope('crm.delivery_complaint.opened', 'crm', 1, {
            crmCaseId: complaint.crmCaseId, caseVersion, reasonCode: 'DAMAGED_ITEM', openedAt: '2026-11-20T15:00:00Z',
            affectedItems: [{ itemCode: this.private.affectedItem, quantity: 1 }], dispatchId: complaint.dispatchId,
        }));
        complaint.caseVersion = Math.max(complaint.caseVersion, caseVersion);
        return envelope;
    }

    async investigate(complaint: Complaint): Promise<void> {
        const command = { expectedVersion: complaint.caseVersion };
        expect((await this.post(`/complaint-cases/${complaint.complaintId}/assign`, command)).status).toBe(200);
        expect((await this.post(`/complaint-cases/${complaint.complaintId}/start-investigation`, command)).status).toBe(200);
    }

    verdictBody(complaint: Complaint, verdict: string) {
        return { expectedVersion: complaint.caseVersion, verdict, decisionReason: this.private.decisionReason, findings: this.private.findings };
    }

    async decide(complaint: Complaint, verdict: 'no_return_required' | 'not_confirmed' | 'request_RMA'): Promise<void> {
        const response = await this.post(`/complaint-cases/${complaint.complaintId}/verdict`, this.verdictBody(complaint, verdict), 'supervisor');
        expect(response.status).toBe(200);
        if (verdict === 'request_RMA') complaint.authorizationRequestId = response.body.authorizationRequestId as string;
    }

    rejection(complaint: Complaint, reasonCode: string, recordVersion: number): Envelope {
        const decidedAt = secondsAgo(40);
        complaint.instants.rejected ??= decidedAt;
        return this.envelope('inventory.return.authorization_rejected', 'inventory', 1, {
            authorizationRequestId: complaint.authorizationRequestId, decision: 'rejected', decidedAt, reasonCode, recordVersion,
        });
    }

    approval(complaint: Complaint, recordVersion = 1): Envelope {
        const approvedAt = secondsAgo(40);
        complaint.instants.approved ??= approvedAt;
        return this.envelope('inventory.return.requested', 'inventory', 2, {
            rmaId: complaint.rmaId, authorizationRequestId: complaint.authorizationRequestId, salesOrderId: complaint.deliveryRef,
            recordVersion, updatedAt: approvedAt, approvedAt, warehouseId: 'WH-LPZ-01',
            contact: { name: this.private.pickupContact, phone: this.private.pickupPhone, email: this.private.pickupEmail },
            pickupAddress: {
                line: this.private.pickupAddress, reference: this.private.pickupReference,
                location: { latitude: -12.123456, longitude: -63.123456 },
            },
            returnReason: this.private.returnReason,
            packages: [{ packageId: `PKG-${complaint.rmaId}`, lengthCm: 20, widthCm: 20, heightCm: 20, grossWeightKg: 2 }],
        });
    }

    async approve(complaint: Complaint): Promise<Envelope> {
        const envelope = await this.deliver('inventory.return.requested', this.approval(complaint));
        const [pickup] = await this.db.query(
            `SELECT dispatch_id, tracking_code, tracking_token FROM dispatches WHERE source_order_ref = $1`, [complaint.rmaId],
        );
        complaint.pickupDispatchId = Number(pickup.dispatch_id);
        this.dispatchIds.push(complaint.pickupDispatchId);
        if (pickup.tracking_token) this.secrets.push(pickup.tracking_token as string);
        return envelope;
    }

    cancellation(complaint: Complaint, reasonCode: string, recordVersion: number): Envelope {
        const cancelledAt = secondsAgo(20);
        complaint.instants.cancelled ??= cancelledAt;
        return this.envelope('inventory.return.cancelled', 'inventory', 1, {
            rmaId: complaint.rmaId, recordVersion, cancelledAt, reasonCode, authorizationRequestId: complaint.authorizationRequestId,
        });
    }

    // ---- coordinator and driver -------------------------------------------------------------------------------------

    /** The planner's proposal (the pickup inside a batch in final review) and the coordinator's final approval. */
    async approveRoute(complaint: Complaint): Promise<{ routeBatchId: number; body: object }> {
        const [{ vehicle_id }] = await this.db.query(
            `INSERT INTO vehicles (vehicle_status_id, type, model, plate, capacity_kg, capacity_m3)
             VALUES ((SELECT vehicle_status_id FROM vehicle_statuses WHERE name = 'active'), 'van', 'E2E CRM updates', $1, 500, 10)
             RETURNING vehicle_id`,
            [`U${this.tag.slice(-7)}${complaint.key}`.slice(0, 15)],
        );
        this.vehicleIds.push(Number(vehicle_id));
        const [{ route_batch_id }] = await this.db.query(
            `INSERT INTO route_batches (status, version, proposed_driver_id, vehicle_id, shift_date, delivery_zone_id)
             VALUES ('pending_final_review', 4, $1, $2, DATE '2043-05-01' + $3::int, $4) RETURNING route_batch_id`,
            [this.users.driver, vehicle_id, complaint.key, this.zoneId],
        );
        const routeBatchId = Number(route_batch_id);
        this.batchIds.push(routeBatchId);
        complaint.routeBatchId = routeBatchId;
        await this.db.query(
            `UPDATE dispatches SET route_batch_id = $2, sequence_order = 1,
                    scheduled_window_start = '2043-05-20T13:00:00Z', scheduled_window_end = '2043-05-20T15:00:00Z'
              WHERE dispatch_id = $1`,
            [complaint.pickupDispatchId, routeBatchId],
        );
        const [{ version }] = await this.db.query(`SELECT version FROM dispatches WHERE dispatch_id = $1`, [complaint.pickupDispatchId]);
        const body = { version: 4, dispatches: [{ dispatchId: complaint.pickupDispatchId, version }] };
        const response = await this.post(`/route-batches/${routeBatchId}/approve-final`, body);
        expect(response.status, JSON.stringify(response.body)).toBe(200);
        return { routeBatchId, body };
    }

    /** The driver accepts the load, starts the route and heads to the customer. */
    async driveToCustomer(complaint: Complaint): Promise<void> {
        const accepted = await this.post(`/route-batches/${complaint.routeBatchId}/accept`, { eventId: uuidv7() }, 'driver');
        expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
        const started = await this.post(`/route-batches/${complaint.routeBatchId}/start`, { eventId: uuidv7() }, 'driver');
        expect(started.status, JSON.stringify(started.body)).toBe(200);
        const heading = await this.patch(`/dispatches/${complaint.pickupDispatchId}/status`, this.statusBody('in_transit'));
        expect(heading.status, JSON.stringify(heading.body)).toBe(200);
    }

    statusBody(status: string) {
        return { status, eventId: uuidv7(), occurredAt: new Date().toISOString(), lat: -12.123456, lng: -63.123456, accuracy: 8 };
    }

    async addEvidence(dispatchId: number, type: 'photo' | 'signature'): Promise<string> {
        const evidenceId = uuidv7();
        await this.db.query(
            `INSERT INTO delivery_evidences (delivery_evidence_id, dispatch_id, type, file_url, receiver_name, receiver_document)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [evidenceId, dispatchId, type, `${this.private.evidenceUrl}/${evidenceId}.jpg`, this.private.receiverName, this.private.receiverDocument],
        );
        return evidenceId;
    }

    async collect(complaint: Complaint): Promise<() => Promise<number>> {
        const photoId = await this.addEvidence(complaint.pickupDispatchId!, 'photo');
        const signatureId = await this.addEvidence(complaint.pickupDispatchId!, 'signature');
        complaint.instants.collected = secondsAgo(5);
        const body = {
            eventId: uuidv7(), checklist: { originalPackaging: true, completeParts: true, noMisuseDamage: false },
            observations: this.private.checklistObservations, photoId, signatureId,
            occurredAt: complaint.instants.collected, lat: -12.123456, lng: -63.123456, accuracy: 8,
        };
        const replay = async () => (await this.post(`/dispatches/${complaint.pickupDispatchId}/return-pickup`, body, 'driver')).status;
        expect(await replay()).toBe(200);
        return replay;
    }

    async reportIncident(complaint: Complaint, reasonCode: string): Promise<() => Promise<number>> {
        complaint.instants.failed = secondsAgo(5);
        const body = {
            incidentId: uuidv7(), reasonCode, observations: this.private.incidentObservations,
            occurredAt: complaint.instants.failed, lat: -12.123456, lng: -63.123456,
            evidenceId: await this.addEvidence(complaint.pickupDispatchId!, 'photo'),
        };
        const replay = async () => (await this.post(`/dispatches/${complaint.pickupDispatchId}/incidents`, body, 'driver')).status;
        expect(await replay()).toBe(201);
        return replay;
    }

    async arrive(complaint: Complaint): Promise<void> {
        const response = await this.post(
            `/dispatches/${complaint.pickupDispatchId}/arrived-at-warehouse`,
            { eventId: uuidv7(), occurredAt: new Date().toISOString(), lat: -12.123456, lng: -63.123456, accuracy: 8 }, 'driver',
        );
        expect(response.status, JSON.stringify(response.body)).toBe(200);
    }

    receipt(complaint: Complaint, result: 'complete' | 'with_differences' | 'rejected'): Envelope {
        complaint.receiptId ??= `RCP-${this.tag}-${complaint.key}`;
        const receivedAt = secondsAgo(2);
        complaint.instants.received = receivedAt;
        const accepted = result === 'complete' ? 1 : 0;
        return this.envelope('inventory.receipt.confirmed', 'inventory', 1, {
            receiptId: complaint.receiptId, recordVersion: 1, updatedAt: receivedAt, receivedAt, warehouseId: 'WH-LPZ-01',
            referenceType: 'rma', referenceId: complaint.rmaId, result,
            items: [{ itemId: this.private.affectedItem, expectedQuantity: 1, acceptedQuantity: accepted, damagedQuantity: 1 - accepted, notes: this.private.itemNotes }],
            notes: this.private.receiptNotes,
        });
    }

    // ---- what Dispatch holds ----------------------------------------------------------------------------------------

    outboxRows(complaint: Complaint) {
        return this.db.query(
            `SELECT message_id, status, attempts, record_version, last_error, payload, created_at
               FROM outbound_messages WHERE type = 'dispatch.delivery_complaint.updated' AND crm_case_id = $1 ORDER BY record_version`,
            [complaint.crmCaseId],
        ) as Promise<{
            message_id: string; status: string; attempts: number; record_version: number; last_error: string | null;
            payload: Record<string, unknown>; created_at: Date;
        }[]>;
    }

    async recordCounter(complaint: Complaint): Promise<number> {
        const [row] = await this.db.query(`SELECT outbound_record_version AS v FROM delivery_complaint_cases WHERE delivery_complaint_case_id = $1`, [complaint.complaintId]);
        return Number(row.v);
    }

    async pickupStatus(complaint: Complaint): Promise<string> {
        const [row] = await this.db.query(
            `SELECT s.name FROM dispatches d JOIN dispatch_statuses s USING (dispatch_status_id) WHERE d.dispatch_id = $1`, [complaint.pickupDispatchId],
        );
        return row.name as string;
    }

    // ---- cleanup ----------------------------------------------------------------------------------------------------

    async cleanUp(db: DataSource = this.db): Promise<void> {
        const like = `%${this.tag}%`;
        const userNames = [`${this.userPrefix}%`];
        await withEventPurge(db, { dispatchRefs: [`SO-${this.tag}-%`, `RMA-${this.tag}-%`], routeBatchIds: this.batchIds, userNames }, async (manager) => {
            const messageIds: { message_id: string }[] = await manager.query(`SELECT message_id FROM outbound_messages WHERE payload::text LIKE $1`, [like]);
            await manager.query(
                `DELETE FROM audit_logs WHERE detail::text LIKE $1 OR detail::text LIKE ANY($2::text[])
                    OR user_id IN (SELECT user_id FROM users WHERE username LIKE ANY($3::text[]))`,
                [like, [...this.inboundIds, ...messageIds.map((row) => row.message_id)].map((id) => `%${id}%`), userNames],
            );
            await manager.query(`DELETE FROM outbound_messages WHERE payload::text LIKE $1`, [like]);
            // Refused requests are audited too, some without an actor (401): they are found by the message they targeted.
            await manager.query(
                `DELETE FROM admin_audit_events WHERE entity_id = ANY($1::text[]) OR actor_user_id IN (SELECT user_id FROM users WHERE username LIKE ANY($2::text[]))`,
                [messageIds.map((row) => row.message_id), userNames],
            );
            await manager.query(`DELETE FROM inbound_messages WHERE message_id = ANY($1::uuid[])`, [this.inboundIds]);
            await manager.query(`DELETE FROM warehouse_receipt_items WHERE receipt_id LIKE $1`, [`RCP-${this.tag}-%`]);
            await manager.query(`DELETE FROM warehouse_receipts WHERE receipt_id LIKE $1`, [`RCP-${this.tag}-%`]);
            await manager.query(`DELETE FROM rma_sync_states WHERE rma_id LIKE $1`, [`RMA-${this.tag}-%`]);
            await manager.query(`DELETE FROM delivery_complaint_cases WHERE crm_case_id LIKE $1`, [`${this.crmPrefix}%`]);
            // Receipts with differences raise operational alerts; their FKs are SET NULL, which would collide on the open subject.
            await manager.query(`DELETE FROM operational_alerts WHERE dispatch_id = ANY($1::int[])`, [this.dispatchIds]);
            await manager.query(`DELETE FROM dispatch_incidents WHERE dispatch_id = ANY($1::int[])`, [this.dispatchIds]);
            await manager.query(`DELETE FROM delivery_evidences WHERE dispatch_id = ANY($1::int[])`, [this.dispatchIds]);
            await manager.query(`DELETE FROM dispatch_packages WHERE dispatch_id = ANY($1::int[])`, [this.dispatchIds]);
            await manager.query(`DELETE FROM dispatches WHERE dispatch_id = ANY($1::int[])`, [this.dispatchIds]);
            await manager.query(`DELETE FROM route_batches WHERE route_batch_id = ANY($1::int[])`, [this.batchIds]);
            await manager.query(`DELETE FROM vehicles WHERE vehicle_id = ANY($1::int[])`, [this.vehicleIds]);
            await manager.query(`DELETE FROM delivery_zones WHERE delivery_zone_id = $1`, [this.zoneId]);
            await manager.query(`DELETE FROM users WHERE username LIKE ANY($1::text[])`, [userNames]);
        });
    }
}

// ---- the authorized sequences, solved by hand -----------------------------------------------------------------------

/** Fields every update carries; each status adds exactly the references listed in the table below. */
export const BASE_FIELDS = ['caseVersion', 'changedAt', 'complaintId', 'crmCaseId', 'dispatchId', 'recordVersion', 'status'];

export const REFERENCES_BY_STATUS: Record<string, string[]> = {
    under_investigation: [],
    no_return_required: [],
    not_confirmed: [],
    authorization_pending: [],
    authorization_approved: ['rmaId', 'pickupDispatchId'],
    authorization_rejected: ['reasonCode'],
    pickup_planned: ['rmaId', 'pickupDispatchId'],
    picked_up: ['rmaId', 'pickupDispatchId'],
    pickup_failed: ['rmaId', 'pickupDispatchId', 'reasonCode'],
    pickup_cancelled: ['rmaId', 'pickupDispatchId', 'reasonCode'],
    receipt_complete: ['rmaId', 'pickupDispatchId', 'receiptId'],
    receipt_with_differences: ['rmaId', 'pickupDispatchId', 'receiptId'],
    receipt_rejected: ['rmaId', 'pickupDispatchId', 'receiptId'],
};

export interface ExpectedStep {
    status: string;
    caseVersion?: number;
    reasonCode?: string;
    /** `changedAt` is exactly the instant the other side reported for this fact. */
    at?: keyof Complaint['instants'];
}

/** The whole `data` CRM must end up holding for each step: nothing missing and nothing extra. */
export function expectedTimeline(complaint: Complaint, steps: ExpectedStep[]): Record<string, unknown>[] {
    return steps.map((step, index) => {
        const references: Record<string, unknown> = {
            rmaId: complaint.rmaId, pickupDispatchId: complaint.pickupDispatchId, receiptId: complaint.receiptId, reasonCode: step.reasonCode,
        };
        return {
            crmCaseId: complaint.crmCaseId,
            complaintId: complaint.complaintId,
            dispatchId: complaint.dispatchId,
            caseVersion: step.caseVersion ?? 1,
            recordVersion: index + 1,
            status: step.status,
            changedAt: step.at ? new Date(complaint.instants[step.at]!).toISOString() : expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
            ...Object.fromEntries(REFERENCES_BY_STATUS[step.status]!.map((name) => [name, references[name]])),
        };
    });
}

export const summary = (timeline: Record<string, unknown>[]) => timeline.map((data) => `${data.recordVersion}:${data.status}`);

// ---- logs -----------------------------------------------------------------------------------------------------------

/** Everything the application writes: the Nest logger at every level (stacks included), the console and the raw streams. */
export class LogCapture implements LoggerService {
    readonly lines: string[] = [];
    private readonly restores: (() => void)[] = [];

    private write(level: string, args: unknown[]): void {
        this.lines.push(`${level} ${args.map((arg) => (arg instanceof Error ? `${arg.message} ${arg.stack}` : typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ')}`);
    }

    log(...args: unknown[]): void { this.write('log', args); }
    error(...args: unknown[]): void { this.write('error', args); }
    warn(...args: unknown[]): void { this.write('warn', args); }
    debug(...args: unknown[]): void { this.write('debug', args); }
    verbose(...args: unknown[]): void { this.write('verbose', args); }
    fatal(...args: unknown[]): void { this.write('fatal', args); }

    captureProcessOutput(): void {
        for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
            const spy = vi.spyOn(console, method).mockImplementation((...args: unknown[]) => this.write(`console.${method}`, args));
            this.restores.push(() => spy.mockRestore());
        }
        for (const stream of [process.stdout, process.stderr]) {
            const original = stream.write;
            stream.write = ((chunk: unknown, ...rest: unknown[]) => {
                this.lines.push(`stream ${String(chunk)}`);
                return (original as (...args: unknown[]) => boolean).call(stream, chunk, ...rest);
            }) as typeof stream.write;
            this.restores.push(() => { stream.write = original; });
        }
    }

    restore(): void {
        for (const restore of this.restores.splice(0)) restore();
    }

    text(): string {
        return this.lines.join('\n');
    }
}

/** The planted values (and any JWT) that appear in a text. An empty list is the only acceptable answer. */
export function leaksIn(text: string, forbidden: string[]): string[] {
    const found = forbidden.filter((value) => value && text.includes(value));
    if (/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./.test(text)) found.push('a JWT');
    return found;
}
