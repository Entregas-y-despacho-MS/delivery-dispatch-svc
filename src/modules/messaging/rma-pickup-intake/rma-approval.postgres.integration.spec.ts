import { randomBytes, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { DataSource, type EntityManager, type QueryRunner } from 'typeorm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TrackedFixtures } from '../../../../test/helpers/tracked-dispatch.fixtures.js';
import { RouteBatchClosingService } from '../../../app/route-batch-closing/services/route-batch-closing.service.js';
import { BatchExitService } from '../../../app/dispatch-reschedule/services/batch-exit.service.js';
import { DispatchCancelService } from '../../../app/dispatch-reschedule/services/dispatch-cancel.service.js';
import { DispatchLockService } from '../../../app/dispatch-reschedule/services/dispatch-lock.service.js';
import { PickupCancellationRequestService } from '../../../app/pickup-orders/pickup-cancellation-request.service.js';
import { OrderDispatchEventEntity } from '../../audit/order-dispatch-events/entities/order-dispatch-event.entity.js';
import { OrderDispatchEventsService } from '../../audit/order-dispatch-events/services/order-dispatch-events.service.js';
import { ReturnPickupPublicationService } from '../../dispatch/return-pickup-publication/return-pickup-publication.service.js';
import { RouteManifestService } from '../../dispatch/route-manifests/services/route-manifest.service.js';
import { MessageValidator } from '../../../plugins/messaging/envelope/message-validator.js';
import type { MessageEnvelope } from '../../../plugins/messaging/envelope/message-envelope.js';
import { generateMessageId } from '../../../plugins/messaging/envelope/uuid-v7.js';
import type { MessageHandler } from '../../../plugins/messaging/message-bus.port.js';
import { RejectedMessageException } from '../../../plugins/messaging/exceptions/rejected-message.exception.js';
import { ComplaintUpdateOutboxService } from '../../dispatch/complaint-cases/services/complaint-update-outbox.service.js';
import { OutboxService } from '../outbound-messages/services/outbox.service.js';
import { INVENTORY_RETURN_REQUESTED_TOPIC, RmaPickupConsumer } from './services/rma-pickup-consumer.service.js';
import { PickupOrderService } from './services/pickup-order.service.js';
import { RmaAuthorizationService } from './services/rma-authorization.service.js';
import { INVENTORY_RETURN_AUTHORIZATION_REJECTED_TOPIC, RmaAuthorizationRejectedConsumer } from './services/rma-authorization-rejected-consumer.service.js';
import { INVENTORY_RETURN_CANCELLED_TOPIC, RmaCancelledConsumer } from './services/rma-cancelled-consumer.service.js';

/**
 * ST-308.3 (approval and versioned update) against PostgreSQL with delivery-dispatch-db migration 036 or later. Skipped
 * unless TEST_DB_PORT is set:
 *   TEST_DB_HOST=localhost TEST_DB_PORT=55432 TEST_DB_USER=postgres TEST_DB_PASSWORD=test TEST_DB_NAME=ddb_test \
 *     npx vitest run rma-approval.postgres
 *
 * The real consumer, pickup service, authorization service and outbox run over real SQL. Each test runs in one transaction
 * that is rolled back, so the case, the pickup and the outbox row of a test never remain; only the shared fixtures (zone,
 * delivered dispatches) are committed, and removed afterwards.
 */
const PORT = process.env.TEST_DB_PORT;
const RUN = randomBytes(4).toString('hex');
const CONTRACTS_DIR = resolve(process.cwd(), 'contracts/messages');
// A square around the pickup address: the zone lookup finds it, so a pickup starts in pickup_scheduled.
const INSIDE = { latitude: -17.78, longitude: -63.18 };
const OUTSIDE = { latitude: -16.0, longitude: -60.0 };

describe.skipIf(!PORT)('RMA approval and versioned update against PostgreSQL (ST-308.3)', () => {
    let dataSource: DataSource;
    let fixtures: TrackedFixtures;
    let runner: QueryRunner;
    let warehouseCode: string;
    let batchId: number;
    let counter = 0;
    let requests: PickupCancellationRequestService;
    let cancellations: DispatchCancelService;
    const handlers = new Map<string, MessageHandler>();
    const lastVersion = new Map<string, number>();
    const events = { emit: vi.fn() };

    const manager = (): EntityManager => runner.manager;
    const options = () => ({ manager: manager() });

    const build = () => {
        const bus = { subscribe: async (topic: string, h: MessageHandler) => void handlers.set(topic, h) };
        const transaction = {
            process: async (_envelope: MessageEnvelope, _key: string, handle: (o: object) => Promise<void>) => {
                await handle(options());
                return 'receipt-committed' as const;
            },
        };
        const syncStates = {
            find: async (rmaId: string) => (lastVersion.has(rmaId) ? { rmaId, lastRecordVersion: lastVersion.get(rmaId)! } : null),
            save: async (state: { rmaId: string; lastRecordVersion: number }) => void lastVersion.set(state.rmaId, state.lastRecordVersion),
        };
        const outbox = new OutboxService(dataSource, MessageValidator.fromDirectory(CONTRACTS_DIR));
        const authorizations = new RmaAuthorizationService(new ComplaintUpdateOutboxService(outbox));
        // The cancellation of Inventory (ST-308.4) runs through the real service of the coordinator's cancellation, over real SQL.
        const returnPickups = new ReturnPickupPublicationService(outbox);
        const dispatchEvents = {
            create: async (data: Record<string, unknown>, opts: { manager: EntityManager }) => {
                await opts.manager.query(
                    `INSERT INTO dispatch_events (dispatch_id, event_type, detail, actor_type, reason, metadata, created_at)
                     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
                    [data.dispatchId, data.eventType, data.detail, data.actorType ?? null, data.reason ?? null, JSON.stringify(data.metadata), data.occurredAt],
                );
            },
        };
        const batchExit = new BatchExitService(new RouteBatchClosingService(), new RouteManifestService());
        const locks = new DispatchLockService(batchExit);
        cancellations = new DispatchCancelService(
            undefined as never, locks, undefined as never, dispatchEvents as never, new RouteBatchClosingService(), batchExit, { emit: vi.fn() } as never,
            new OrderDispatchEventsService(undefined as never), returnPickups,
        );
        requests = new PickupCancellationRequestService(undefined as never, locks, returnPickups, dispatchEvents as never);
        const pickups = new PickupOrderService(cancellations);
        return [
            new RmaPickupConsumer(bus as never, transaction as never, syncStates as never, pickups, events as never, authorizations),
            new RmaAuthorizationRejectedConsumer(bus as never, transaction as never, authorizations),
            new RmaCancelledConsumer(bus as never, transaction as never, syncStates as never, pickups, events as never, authorizations),
        ];
    };

    const rma = () => `RMA-IT-${RUN}-${++counter}`;
    const requested = (rmaId: string, extra: Record<string, unknown> = {}) => ({
        rmaId,
        recordVersion: 1,
        updatedAt: '2026-11-28T14:00:00Z',
        approvedAt: '2026-11-28T13:00:00Z',
        warehouseId: warehouseCode,
        contact: { name: 'Cliente Uno', phone: '77712345' },
        pickupAddress: { line: 'Av. Siempre Viva 123', location: INSIDE },
        returnReason: 'Producto defectuoso',
        packages: [{ packageId: 'PKG-1', lengthCm: 30, widthCm: 20, heightCm: 15, grossWeightKg: 4.5 }],
        ...extra,
    });
    const send = async (data: Record<string, unknown>, schemaVersion: number) => {
        const envelope: MessageEnvelope = {
            messageId: randomUUID(), type: INVENTORY_RETURN_REQUESTED_TOPIC, source: 'inventory', schemaVersion,
            occurredAt: '2026-11-28T14:00:00Z', data,
        };
        return await handlers.get(INVENTORY_RETURN_REQUESTED_TOPIC)!(envelope);
    };
    const cancel = async (rmaId: string, extra: Record<string, unknown> = {}) => {
        const envelope: MessageEnvelope = {
            messageId: randomUUID(), type: INVENTORY_RETURN_CANCELLED_TOPIC, source: 'inventory', schemaVersion: 1,
            occurredAt: '2026-11-28T16:00:00Z',
            data: { rmaId, recordVersion: 2, cancelledAt: '2026-11-28T16:00:00Z', reasonCode: 'CUSTOMER_WITHDREW', ...extra },
        };
        return await handlers.get(INVENTORY_RETURN_CANCELLED_TOPIC)!(envelope);
    };
    const reject = async (authorizationRequestId: string, extra: Record<string, unknown> = {}) => {
        const envelope: MessageEnvelope = {
            messageId: randomUUID(), type: INVENTORY_RETURN_AUTHORIZATION_REJECTED_TOPIC, source: 'inventory', schemaVersion: 1,
            occurredAt: '2026-11-28T15:00:00Z',
            data: { authorizationRequestId, decision: 'rejected', decidedAt: '2026-11-28T15:00:00Z', reasonCode: 'NO_STOCK', recordVersion: 1, ...extra },
        };
        return await handlers.get(INVENTORY_RETURN_AUTHORIZATION_REJECTED_TOPIC)!(envelope);
    };

    /** A complaint case with a request for authorization, as ES-45 leaves it after the `request_RMA` verdict. */
    const newCase = async (overrides: { rmaId?: string; status?: string } = {}) => {
        const { dispatchId } = await fixtures.create({ status: 'delivered', routeBatchId: batchId, sequence: ++counter });
        const [user] = (await manager().query(
            `INSERT INTO users (role_id, full_name, username, password_hash)
             VALUES ((SELECT role_id FROM roles WHERE name = 'coordinator'), 'IT coordinator', $1, 'not-a-real-hash') RETURNING user_id`,
            [`it-${RUN}-${++counter}`],
        )) as { user_id: number }[];
        const authorizationRequestId = generateMessageId(); // the messageId of the request: a UUID v7, as the outgoing contracts require
        const crmCaseId = `CRM-${RUN}-${counter}`;
        const withStatus = overrides.status !== undefined;
        const [created] = (await manager().query(
            `INSERT INTO delivery_complaint_cases (
                message_id, source, crm_case_id, case_version, dispatch_id, reason_code, affected_items, opened_at,
                investigation_status, assigned_user_id, assigned_at, investigation_started_at, verdict, decision_reason,
                decided_by_user_id, decided_at, authorization_request_id, rma_id, authorization_status,
                authorization_decided_at, authorization_reason_code, authorization_record_version
             ) VALUES ($1, 'crm', $2, 3, $3, 'DAMAGED_ITEM', '[{"itemCode":"SKU-1","quantity":1}]'::jsonb, NOW(),
                'decided', $4, NOW(), NOW(), 'request_RMA', 'confirmed damage', $4, NOW(), $5, $6, $7, $8, $9, $10)
             RETURNING delivery_complaint_case_id`,
            [
                randomUUID(), crmCaseId, dispatchId, user.user_id, authorizationRequestId, overrides.rmaId ?? null,
                overrides.status ?? null, withStatus ? new Date() : null,
                overrides.status === 'rejected' ? 'NO_STOCK' : null, overrides.status === 'rejected' ? 1 : null,
            ],
        )) as { delivery_complaint_case_id: number }[];
        return { complaintId: created.delivery_complaint_case_id, authorizationRequestId, crmCaseId, userId: user.user_id };
    };

    const pickupsOf = async (rmaId: string) =>
        (await manager().query(
            `SELECT d.dispatch_id, s.name AS status, d.delivery_address, d.contact_name, d.estimated_boxes, d.route_batch_id
               FROM dispatches d JOIN dispatch_statuses s USING (dispatch_status_id)
              WHERE d.source_order_ref = $1`,
            [rmaId],
        )) as { dispatch_id: number; status: string; delivery_address: string; contact_name: string; estimated_boxes: number; route_batch_id: number | null }[];
    const caseOf = async (complaintId: number) =>
        ((await manager().query(`SELECT rma_id, authorization_status, authorization_decided_at, outbound_record_version FROM delivery_complaint_cases WHERE delivery_complaint_case_id = $1`, [complaintId])) as {
            rma_id: string | null; authorization_status: string | null; authorization_decided_at: Date | null; outbound_record_version: number;
        }[])[0];
    const outboxOf = async (crmCaseId: string) =>
        (await manager().query(
            `SELECT record_version, payload->'data' AS data FROM outbound_messages WHERE crm_case_id = $1 ORDER BY record_version`,
            [crmCaseId],
        )) as { record_version: number; data: Record<string, unknown> }[];
    const eventTypes = async (dispatchId: number) =>
        ((await manager().query(`SELECT event_type FROM dispatch_events WHERE dispatch_id = $1 ORDER BY dispatch_event_id`, [dispatchId])) as { event_type: string }[]).map((r) => r.event_type);
    const packagesOf = async (dispatchId: number) =>
        ((await manager().query(`SELECT external_package_id FROM dispatch_packages WHERE dispatch_id = $1 ORDER BY 1`, [dispatchId])) as { external_package_id: string }[]).map((r) => r.external_package_id);

    beforeAll(async () => {
        dataSource = new DataSource({
            type: 'postgres', host: process.env.TEST_DB_HOST ?? 'localhost', port: Number(PORT),
            username: process.env.TEST_DB_USER, password: process.env.TEST_DB_PASSWORD, database: process.env.TEST_DB_NAME,
            // The cancellation writes the order/dispatch history through `manager.getRepository(OrderDispatchEventEntity)`.
            entities: [OrderDispatchEventEntity],
        });
        await dataSource.initialize();
        fixtures = new TrackedFixtures(dataSource, `RMA${RUN}`);
        const [warehouse] = await fixtures.warehouses();
        warehouseCode = warehouse!.code;
        const zoneId = await fixtures.createZone('R');
        await dataSource.query(`UPDATE delivery_zones SET boundary = '((-63.3,-17.9),(-63.0,-17.9),(-63.0,-17.6),(-63.3,-17.6))'::polygon WHERE delivery_zone_id = $1`, [zoneId]);
        batchId = await fixtures.createBatch({
            shiftDate: '2026-11-28', vehicleId: await fixtures.createVehicle(), zoneId, warehouseId: warehouse!.id, status: 'in_execution',
        });
    });

    beforeEach(async () => {
        lastVersion.clear();
        events.emit.mockClear();
        runner = dataSource.createQueryRunner();
        await runner.connect();
        await runner.startTransaction();
        for (const consumer of build()) await consumer.onModuleInit();
    });

    afterEach(async () => {
        await runner.rollbackTransaction();
        await runner.release();
    });

    afterAll(async () => {
        if (!dataSource?.isInitialized) return;
        await fixtures.cleanup();
        await dataSource.destroy();
    });

    it('approval (v2) creates one stop, links the RMA to the case and queues the update for CRM in the same transaction', async () => {
        const complaint = await newCase();
        const rmaId = rma();

        await send(requested(rmaId, { authorizationRequestId: complaint.authorizationRequestId }), 2);

        const [pickup, ...others] = await pickupsOf(rmaId);
        expect(others).toEqual([]);
        expect(pickup).toMatchObject({ status: 'pickup_scheduled', delivery_address: 'Av. Siempre Viva 123', estimated_boxes: 1, route_batch_id: null });
        expect(await caseOf(complaint.complaintId)).toMatchObject({ rma_id: rmaId, authorization_status: 'approved', outbound_record_version: 1 });
        const [update, ...more] = await outboxOf(complaint.crmCaseId);
        expect(more).toEqual([]);
        expect(update.data).toMatchObject({ status: 'authorization_approved', rmaId, pickupDispatchId: pickup.dispatch_id, recordVersion: 1 });
        expect(events.emit).toHaveBeenCalledTimes(1);
    });

    it('a newer version updates the same stop: no second stop, no second CRM update, the creation event is kept', async () => {
        const complaint = await newCase();
        const rmaId = rma();
        const auth = { authorizationRequestId: complaint.authorizationRequestId };
        await send(requested(rmaId, auth), 2);
        const [created] = await pickupsOf(rmaId);

        await send(
            requested(rmaId, {
                ...auth, recordVersion: 2, contact: { name: 'Cliente Dos', phone: '77700000' },
                pickupAddress: { line: 'Calle Nueva 5', location: INSIDE },
                packages: [{ packageId: 'PKG-2', lengthCm: 10, widthCm: 10, heightCm: 10, grossWeightKg: 1 }],
            }),
            2,
        );

        const rows = await pickupsOf(rmaId);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ dispatch_id: created.dispatch_id, delivery_address: 'Calle Nueva 5', contact_name: 'Cliente Dos', status: 'pickup_scheduled' });
        expect(await packagesOf(created.dispatch_id)).toEqual(['PKG-2']);
        expect(await eventTypes(created.dispatch_id)).toEqual(['created_from_rma', 'updated_from_rma']);
        expect(await outboxOf(complaint.crmCaseId)).toHaveLength(1);
        expect((await caseOf(complaint.complaintId)).outbound_record_version).toBe(1);
        expect(events.emit).toHaveBeenCalledTimes(1); // the status did not change: only the creation was announced
    });

    it('an update preserves the evidence of the stop and re-plans it to address_review when the new address has no zone', async () => {
        const complaint = await newCase();
        const rmaId = rma();
        const auth = { authorizationRequestId: complaint.authorizationRequestId };
        await send(requested(rmaId, auth), 2);
        const [created] = await pickupsOf(rmaId);
        await manager().query(`INSERT INTO delivery_evidences (delivery_evidence_id, dispatch_id, type, file_url) VALUES ($1, $2, 'photo', 'stored://it')`, [randomUUID(), created.dispatch_id]);

        await send(requested(rmaId, { ...auth, recordVersion: 2, pickupAddress: { line: 'Sin zona', location: OUTSIDE } }), 2);

        expect((await pickupsOf(rmaId))[0]).toMatchObject({ dispatch_id: created.dispatch_id, status: 'address_review' });
        const [{ count }] = (await manager().query(`SELECT count(*)::int AS count FROM delivery_evidences WHERE dispatch_id = $1`, [created.dispatch_id])) as { count: number }[];
        expect(count).toBe(1);
        expect(events.emit).toHaveBeenCalledTimes(2);
        expect(events.emit.mock.calls[1][1]).toMatchObject({ status: 'address_review', previousStatus: 'pickup_scheduled' });
    });

    it('a stop already in a route batch is not modified: it records the version and alerts the coordinator', async () => {
        const complaint = await newCase();
        const rmaId = rma();
        const auth = { authorizationRequestId: complaint.authorizationRequestId };
        await send(requested(rmaId, auth), 2);
        const [created] = await pickupsOf(rmaId);
        await manager().query(`UPDATE dispatches SET route_batch_id = $1 WHERE dispatch_id = $2`, [batchId, created.dispatch_id]);

        await send(requested(rmaId, { ...auth, recordVersion: 2, pickupAddress: { line: 'Calle Nueva 5', location: INSIDE } }), 2);

        expect((await pickupsOf(rmaId))[0]).toMatchObject({ delivery_address: 'Av. Siempre Viva 123', status: 'pickup_scheduled' });
        expect(await eventTypes(created.dispatch_id)).toEqual(['created_from_rma', 'change_requires_attention']);
        expect(lastVersion.get(rmaId)).toBe(2);
        const [audit] = (await manager().query(`SELECT detail FROM audit_logs WHERE action = 'rma_pickup_update_requires_coordinator' ORDER BY 1 DESC LIMIT 1`)) as { detail: string }[];
        expect(JSON.parse(String(typeof audit.detail === "string" ? audit.detail : JSON.stringify(audit.detail)))).toMatchObject({ rmaId, dispatchId: created.dispatch_id });
    });

    it('the alert keeps what the new version asks for; a later version that asks for nothing new raises no second alert', async () => {
        const complaint = await newCase();
        const rmaId = rma();
        const auth = { authorizationRequestId: complaint.authorizationRequestId };
        await send(requested(rmaId, auth), 2);
        const [created] = await pickupsOf(rmaId);
        await manager().query(`UPDATE dispatches SET route_batch_id = $1 WHERE dispatch_id = $2`, [batchId, created.dispatch_id]);
        const asked = {
            ...auth, pickupAddress: { line: 'Calle Nueva 5', location: INSIDE }, contact: { name: 'Cliente Dos', phone: '77700000' },
            packages: [{ packageId: 'PKG-2', lengthCm: 10, widthCm: 10, heightCm: 10, grossWeightKg: 1 }],
        };

        await send(requested(rmaId, { ...asked, recordVersion: 2 }), 2);
        await send(requested(rmaId, { ...asked, recordVersion: 3 }), 2);

        const alerts = (await manager().query(
            `SELECT metadata FROM dispatch_events WHERE dispatch_id = $1 AND event_type = 'change_requires_attention' ORDER BY dispatch_event_id`, [created.dispatch_id],
        )) as { metadata: { changedBlocks: string[]; changes: Record<string, { from: unknown; to: unknown }> } }[];
        expect(alerts).toHaveLength(1); // version 3 asks for the same: nothing new to alert
        expect(alerts[0].metadata.changedBlocks).toEqual(['address', 'contact', 'packages']);
        expect(alerts[0].metadata.changes.address).toEqual({
            from: { line: 'Av. Siempre Viva 123', reference: null, latitude: -17.78, longitude: -63.18 },
            to: { line: 'Calle Nueva 5', reference: null, latitude: INSIDE.latitude, longitude: INSIDE.longitude },
        });
        expect(alerts[0].metadata.changes.contact).toEqual({ from: { name: 'Cliente Uno', phone: '77712345', email: null }, to: { name: 'Cliente Dos', phone: '77700000', email: null } });
        expect(alerts[0].metadata.changes.packages.to).toEqual([{ packageId: 'PKG-2', lengthCm: 10, widthCm: 10, heightCm: 10, grossWeightKg: 1 }]);
        expect(lastVersion.get(rmaId)).toBe(3);
        expect((await pickupsOf(rmaId))[0].delivery_address).toBe('Av. Siempre Viva 123'); // the stop itself is untouched
    });

    it('a version that is not newer changes nothing', async () => {
        const complaint = await newCase();
        const rmaId = rma();
        const auth = { authorizationRequestId: complaint.authorizationRequestId };
        await send(requested(rmaId, { ...auth, recordVersion: 3 }), 2);

        await send(requested(rmaId, { ...auth, recordVersion: 2, pickupAddress: { line: 'Vieja', location: INSIDE } }), 2);

        expect((await pickupsOf(rmaId))[0].delivery_address).toBe('Av. Siempre Viva 123');
    });

    it('rejects an unknown authorization without creating anything', async () => {
        const rmaId = rma();

        const error = await send(requested(rmaId, { authorizationRequestId: randomUUID() }), 2).catch((e: unknown) => e);

        expect((error as RejectedMessageException).reasonCode).toBe('unknown_authorization');
        expect(await pickupsOf(rmaId)).toEqual([]);
    });

    it('rejects an approval for a request Inventory already rejected', async () => {
        const complaint = await newCase({ status: 'rejected' });
        const rmaId = rma();

        const error = await send(requested(rmaId, { authorizationRequestId: complaint.authorizationRequestId }), 2).catch((e: unknown) => e);

        expect((error as RejectedMessageException).reasonCode).toBe('authorization_already_rejected');
        expect(await pickupsOf(rmaId)).toEqual([]);
        expect((await caseOf(complaint.complaintId)).authorization_status).toBe('rejected');
    });

    it('rejects ambiguous correlation: the request is linked to another RMA, or the RMA to another case', async () => {
        const linked = await newCase({ rmaId: rma(), status: 'approved' });
        const rmaId = rma();

        const toOtherRma = await send(requested(rmaId, { authorizationRequestId: linked.authorizationRequestId }), 2).catch((e: unknown) => e);
        expect((toOtherRma as RejectedMessageException).reasonCode).toBe('ambiguous_correlation');

        const owner = await newCase({ rmaId: rma(), status: 'approved' });
        const free = await newCase();
        const ownerRma = ((await manager().query(`SELECT rma_id FROM delivery_complaint_cases WHERE delivery_complaint_case_id = $1`, [owner.complaintId])) as { rma_id: string }[])[0].rma_id;
        const rmaOfOther = await send(requested(ownerRma, { authorizationRequestId: free.authorizationRequestId }), 2).catch((e: unknown) => e);
        expect((rmaOfOther as RejectedMessageException).reasonCode).toBe('ambiguous_correlation');
        expect(await pickupsOf(rmaId)).toEqual([]);
    });

    it('version 1 of an RMA that belongs to a complaint is rejected; a free RMA still creates its stop without touching any case', async () => {
        const owner = await newCase({ rmaId: rma(), status: 'approved' });
        const ownerRma = ((await manager().query(`SELECT rma_id FROM delivery_complaint_cases WHERE delivery_complaint_case_id = $1`, [owner.complaintId])) as { rma_id: string }[])[0].rma_id;

        const error = await send(requested(ownerRma), 1).catch((e: unknown) => e);
        expect((error as RejectedMessageException).reasonCode).toBe('correlated_rma_requires_v2');

        const legacy = rma();
        await send(requested(legacy), 1);
        expect(await pickupsOf(legacy)).toHaveLength(1);
        expect(await outboxOf(owner.crmCaseId)).toEqual([]);
    });

    describe('rejection by Inventory', () => {
        it('stores the rejection on the case, tells CRM and creates no pickup', async () => {
            const complaint = await newCase();

            await reject(complaint.authorizationRequestId);

            expect(await caseOf(complaint.complaintId)).toMatchObject({ rma_id: null, authorization_status: 'rejected', outbound_record_version: 1 });
            const [row] = (await manager().query(
                `SELECT authorization_reason_code, authorization_record_version FROM delivery_complaint_cases WHERE delivery_complaint_case_id = $1`,
                [complaint.complaintId],
            )) as { authorization_reason_code: string; authorization_record_version: number }[];
            expect(row).toEqual({ authorization_reason_code: 'NO_STOCK', authorization_record_version: 1 });
            const [update, ...more] = await outboxOf(complaint.crmCaseId);
            expect(more).toEqual([]);
            expect(update.data).toMatchObject({ status: 'authorization_rejected', reasonCode: 'NO_STOCK', recordVersion: 1 });
            expect(update.data).not.toHaveProperty('rmaId');
            const [{ count }] = (await manager().query(`SELECT count(*)::int AS count FROM dispatches WHERE return_reason IS NOT NULL AND source_order_ref LIKE $1`, [`RMA-IT-${RUN}%`])) as { count: number }[];
            expect(count).toBe(0);
        });

        it('a repeated or stale rejection changes nothing and sends nothing more', async () => {
            const complaint = await newCase();
            await reject(complaint.authorizationRequestId, { recordVersion: 2 });

            await reject(complaint.authorizationRequestId, { recordVersion: 2, reasonCode: 'OTHER_CAUSE' });
            await reject(complaint.authorizationRequestId, { recordVersion: 1, reasonCode: 'OLDER_CAUSE' });

            const [row] = (await manager().query(`SELECT authorization_reason_code, authorization_record_version FROM delivery_complaint_cases WHERE delivery_complaint_case_id = $1`, [complaint.complaintId])) as {
                authorization_reason_code: string; authorization_record_version: number;
            }[];
            expect(row).toEqual({ authorization_reason_code: 'NO_STOCK', authorization_record_version: 2 });
            expect(await outboxOf(complaint.crmCaseId)).toHaveLength(1);
        });

        it('a newer rejection with another reason updates the case and queues the state in force', async () => {
            const complaint = await newCase();
            await reject(complaint.authorizationRequestId);

            await reject(complaint.authorizationRequestId, { recordVersion: 2, reasonCode: 'OUT_OF_WARRANTY' });

            const updates = await outboxOf(complaint.crmCaseId);
            expect(updates.map((u) => [u.record_version, u.data.reasonCode])).toEqual([[1, 'NO_STOCK'], [2, 'OUT_OF_WARRANTY']]);
        });

        it('rejects an unknown request, and a request that was already approved keeps its stop', async () => {
            const unknown = await reject(randomUUID()).catch((e: unknown) => e);
            expect((unknown as RejectedMessageException).reasonCode).toBe('unknown_authorization');

            const complaint = await newCase();
            const rmaId = rma();
            await send(requested(rmaId, { authorizationRequestId: complaint.authorizationRequestId }), 2);

            const contradiction = await reject(complaint.authorizationRequestId).catch((e: unknown) => e);

            expect((contradiction as RejectedMessageException).reasonCode).toBe('authorization_already_approved');
            expect(await caseOf(complaint.complaintId)).toMatchObject({ rma_id: rmaId, authorization_status: 'approved' });
            expect(await pickupsOf(rmaId)).toHaveLength(1);
        });

        it('an approval after a rejection is rejected and creates no stop', async () => {
            const complaint = await newCase();
            await reject(complaint.authorizationRequestId);
            const rmaId = rma();

            const error = await send(requested(rmaId, { authorizationRequestId: complaint.authorizationRequestId }), 2).catch((e: unknown) => e);

            expect((error as RejectedMessageException).reasonCode).toBe('authorization_already_rejected');
            expect(await pickupsOf(rmaId)).toEqual([]);
        });
    });

    describe('cancellation confirmed by Inventory', () => {
        const approved = async () => {
            const complaint = await newCase();
            const rmaId = rma();
            await send(requested(rmaId, { authorizationRequestId: complaint.authorizationRequestId }), 2);
            const [stop] = await pickupsOf(rmaId);
            return { complaint, rmaId, stop };
        };
        const statusOf = async (complaintId: number) =>
            ((await manager().query(`SELECT authorization_status, authorization_reason_code FROM delivery_complaint_cases WHERE delivery_complaint_case_id = $1`, [complaintId])) as {
                authorization_status: string; authorization_reason_code: string | null;
            }[])[0];

        it('cancels the stop, marks the case cancelled and tells CRM, in one transaction', async () => {
            const { complaint, rmaId, stop } = await approved();

            await cancel(rmaId, { authorizationRequestId: complaint.authorizationRequestId });

            expect((await pickupsOf(rmaId))[0]).toMatchObject({ dispatch_id: stop.dispatch_id, status: 'cancelled' });
            expect(await statusOf(complaint.complaintId)).toEqual({ authorization_status: 'cancelled', authorization_reason_code: 'CUSTOMER_WITHDREW' });
            expect((await caseOf(complaint.complaintId)).rma_id).toBe(rmaId);
            const updates = await outboxOf(complaint.crmCaseId);
            expect(updates.map((u) => u.data.status)).toEqual(['authorization_approved', 'pickup_cancelled']);
            expect(updates[1].data).toMatchObject({ rmaId, pickupDispatchId: stop.dispatch_id, reasonCode: 'CUSTOMER_WITHDREW', recordVersion: 2 });
            expect(await eventTypes(stop.dispatch_id)).toEqual(['created_from_rma', 'cancelled_from_rma']);
            expect(events.emit).toHaveBeenLastCalledWith('dispatch.status_changed', expect.objectContaining({ dispatchId: stop.dispatch_id, status: 'cancelled', previousStatus: 'pickup_scheduled' }));
        });

        it('an old or repeated version changes nothing, and a later `requested` does not reopen the stop', async () => {
            const { complaint, rmaId, stop } = await approved();
            await cancel(rmaId, { recordVersion: 3 });

            await cancel(rmaId, { recordVersion: 3, reasonCode: 'OTHER_CAUSE' });
            await cancel(rmaId, { recordVersion: 2, reasonCode: 'OLDER_CAUSE' });
            await send(requested(rmaId, { authorizationRequestId: complaint.authorizationRequestId, recordVersion: 4, pickupAddress: { line: 'Reabierta', location: INSIDE } }), 2);

            expect((await pickupsOf(rmaId))[0]).toMatchObject({ dispatch_id: stop.dispatch_id, status: 'cancelled', delivery_address: 'Av. Siempre Viva 123' });
            expect((await statusOf(complaint.complaintId)).authorization_reason_code).toBe('CUSTOMER_WITHDREW');
            expect(await outboxOf(complaint.crmCaseId)).toHaveLength(2);
        });

        it('a stop the driver is already at (in_transit) is left as it is and the coordinator is alerted, but Inventory cancelled the RMA: the case ends cancelled and CRM hears it', async () => {
            const { complaint, rmaId, stop } = await approved();
            await manager().query(`UPDATE dispatches SET route_batch_id = $1, dispatch_status_id = (SELECT dispatch_status_id FROM dispatch_statuses WHERE name = 'in_transit') WHERE dispatch_id = $2`, [batchId, stop.dispatch_id]);

            await cancel(rmaId);

            expect((await pickupsOf(rmaId))[0].status).toBe('in_transit');
            expect((await statusOf(complaint.complaintId)).authorization_status).toBe('cancelled');
            expect((await outboxOf(complaint.crmCaseId)).map((u) => u.data.status)).toEqual(['authorization_approved', 'pickup_cancelled']);
            expect(await eventTypes(stop.dispatch_id)).toEqual(['created_from_rma', 'change_requires_attention']);
            expect(lastVersion.get(rmaId)).toBe(2);
        });

        it('after that the coordinator is no longer blocked: the case is not an approved RMA, so a stop that can still be cancelled by hand can be', async () => {
            const { complaint, rmaId, stop } = await approved();
            await manager().query(`UPDATE dispatches SET route_batch_id = $1, dispatch_status_id = (SELECT dispatch_status_id FROM dispatch_statuses WHERE name = 'in_transit') WHERE dispatch_id = $2`, [batchId, stop.dispatch_id]);
            await cancel(rmaId);
            await manager().query(`UPDATE dispatches SET route_batch_id = NULL, dispatch_status_id = (SELECT dispatch_status_id FROM dispatch_statuses WHERE name = 'pickup_scheduled') WHERE dispatch_id = $1`, [stop.dispatch_id]);

            const direct = (cancellations as unknown as { apply: (...args: unknown[]) => Promise<{ result: { status: string } }> })
                .apply(manager(), stop.dispatch_id, { reason: 'The coordinator closes it.' }, complaint.userId, 'warehouse_return_pickup', new Date());

            await expect(direct).resolves.toMatchObject({ result: { status: 'cancelled' } });
        });

        it('a version that takes back what the last alert asked for is told, so the next one asking for it again is not taken for a repeat', async () => {
            const complaint = await newCase();
            const rmaId = rma();
            const auth = { authorizationRequestId: complaint.authorizationRequestId };
            await send(requested(rmaId, auth), 2);
            const [created] = await pickupsOf(rmaId);
            await manager().query(`UPDATE dispatches SET route_batch_id = $1 WHERE dispatch_id = $2`, [batchId, created.dispatch_id]);
            const other = { ...auth, pickupAddress: { line: 'Calle Nueva 5', location: INSIDE } };

            await send(requested(rmaId, { ...other, recordVersion: 2 }), 2); // asks for B: alert
            await send(requested(rmaId, { ...auth, recordVersion: 3 }), 2); // back to A (what the stop has): takes it back, alert
            await send(requested(rmaId, { ...other, recordVersion: 4 }), 2); // B again: not a repeat of v2

            const alerts = (await manager().query(
                `SELECT metadata FROM dispatch_events WHERE dispatch_id = $1 AND event_type = 'change_requires_attention' ORDER BY dispatch_event_id`, [created.dispatch_id],
            )) as { metadata: { changedBlocks: string[]; withdrawn?: boolean } }[];
            expect(alerts.map((a) => [a.metadata.changedBlocks, a.metadata.withdrawn ?? false])).toEqual([[['address'], false], [[], true], [['address'], false]]);
        });

        it('rejects an RMA without a stop, and an authorizationRequestId that is not the case\'s', async () => {
            const unknownRma = await cancel(rma()).catch((e: unknown) => e);
            expect((unknownRma as RejectedMessageException).reasonCode).toBe('unknown_rma');

            // Fixtures first: a message that creates a stop holds the tracking-code counter until the test transaction ends.
            const other = await newCase();
            const { complaint, rmaId, stop } = await approved();
            const ambiguous = await cancel(rmaId, { authorizationRequestId: other.authorizationRequestId }).catch((e: unknown) => e);
            const unknownAuth = await cancel(rmaId, { authorizationRequestId: randomUUID() }).catch((e: unknown) => e);

            expect((ambiguous as RejectedMessageException).reasonCode).toBe('ambiguous_correlation');
            expect((unknownAuth as RejectedMessageException).reasonCode).toBe('unknown_authorization');
            expect((await pickupsOf(rmaId))[0]).toMatchObject({ dispatch_id: stop.dispatch_id, status: 'pickup_scheduled' });
            expect((await statusOf(complaint.complaintId)).authorization_status).toBe('approved');
        });

        it('a stop the coordinator had already cancelled still gets Inventory\'s confirmation recorded on the case and sent to CRM', async () => {
            const { complaint, rmaId, stop } = await approved();
            await manager().query(
                `UPDATE dispatches SET dispatch_status_id = (SELECT dispatch_status_id FROM dispatch_statuses WHERE name = 'cancelled') WHERE dispatch_id = $1`,
                [stop.dispatch_id],
            );

            await cancel(rmaId);

            expect(await statusOf(complaint.complaintId)).toEqual({ authorization_status: 'cancelled', authorization_reason_code: 'CUSTOMER_WITHDREW' });
            expect((await outboxOf(complaint.crmCaseId)).map((u) => u.data.status)).toEqual(['authorization_approved', 'pickup_cancelled']);
            expect(await eventTypes(stop.dispatch_id)).toEqual(['created_from_rma']);
        });

        it('a reserved MANUAL- rmaId never reaches a pickup registered by hand', async () => {
            const error = await cancel('MANUAL-DSP-2026-00001').catch((e: unknown) => e);

            expect((error as RejectedMessageException).reasonCode).toBe('reserved_rma_prefix');
        });

        it.each([
            ['pickup_scheduled', 'provisional'],
            ['assigned', 'confirmed'],
        ])('a %s stop in a %s batch (it has not left) is cancelled and leaves the batch, taken out by the system', async (status, batchStatus) => {
            const [warehouse] = await fixtures.warehouses();
            const notStarted = await fixtures.createBatch({
                shiftDate: '2026-11-30', vehicleId: await fixtures.createVehicle(), zoneId: await fixtures.createZone('N'), warehouseId: warehouse!.id, status: batchStatus,
            });
            const { complaint, rmaId, stop } = await approved();
            await manager().query(
                `UPDATE dispatches SET route_batch_id = $1, sequence_order = 1, dispatch_status_id = (SELECT dispatch_status_id FROM dispatch_statuses WHERE name = $3) WHERE dispatch_id = $2`,
                [notStarted, stop.dispatch_id, status],
            );

            await cancel(rmaId, { authorizationRequestId: complaint.authorizationRequestId });

            expect((await pickupsOf(rmaId))[0]).toMatchObject({ dispatch_id: stop.dispatch_id, status: 'cancelled', route_batch_id: null });
            expect((await statusOf(complaint.complaintId)).authorization_status).toBe('cancelled');
            const [removed] = (await manager().query(
                `SELECT actor_type, actor_user_id, metadata->>'cause' AS cause FROM route_batch_events WHERE route_batch_id = $1 AND event_type = 'order_removed'`,
                [notStarted],
            )) as { actor_type: string; actor_user_id: number | null; cause: string }[];
            expect(removed).toEqual({ actor_type: 'system', actor_user_id: null, cause: 'inventory_cancelled' });
            expect(events.emit).toHaveBeenLastCalledWith('dispatch.status_changed', expect.objectContaining({ dispatchId: stop.dispatch_id, status: 'cancelled', previousStatus: status }));
        });

        it('tells Inventory the pickup is cancelled (status_changed) and CRM that the complaint ends cancelled, in the same transaction', async () => {
            const { complaint, rmaId, stop } = await approved();

            await cancel(rmaId, { authorizationRequestId: complaint.authorizationRequestId });

            const toInventory = (await manager().query(
                `SELECT type, payload->'data' AS data FROM outbound_messages WHERE payload->'data'->>'rmaId' = $1 AND type = 'dispatch.return_pickup.status_changed'`,
                [rmaId],
            )) as { type: string; data: Record<string, unknown> }[];
            expect(toInventory).toHaveLength(1);
            expect(toInventory[0].data).toMatchObject({
                rmaId, pickupDispatchId: stop.dispatch_id, recordVersion: 1, status: 'cancelled', reasonCode: 'CUSTOMER_WITHDREW', crmCaseId: complaint.crmCaseId,
            });
            expect((await outboxOf(complaint.crmCaseId)).map((u) => u.data.status)).toEqual(['authorization_approved', 'pickup_cancelled']);
        });

        it('keeps the instant Inventory sent in the history the reporting views read, and the RMA in the event; only closed_at is clamped', async () => {
            const { rmaId, stop } = await approved();
            const future = new Date(Date.now() + 5 * 24 * 3600_000).toISOString();

            await cancel(rmaId, { cancelledAt: future });

            const [event] = (await manager().query(
                `SELECT metadata, created_at FROM dispatch_events WHERE dispatch_id = $1 AND event_type = 'cancelled_from_rma'`, [stop.dispatch_id],
            )) as { metadata: { cancelledAt: string; rmaId: string }; created_at: Date }[];
            expect(event.metadata).toMatchObject({ cancelledAt: future, rmaId });
            expect(new Date(event.created_at).toISOString()).toBe(future);
            const [{ closed_at }] = (await manager().query(`SELECT closed_at FROM dispatches WHERE dispatch_id = $1`, [stop.dispatch_id])) as { closed_at: Date }[];
            expect(new Date(closed_at).getTime()).toBeLessThanOrEqual(Date.now());
        });

        describe.each(['incident', 'not_delivered'])('a failed pickup (%s) in a route already on the street', (failed) => {
            const askToCancel = async (dispatchId: number, userId: number) =>
                await (requests as unknown as { apply: (...args: unknown[]) => Promise<Record<string, unknown>> }).apply(manager(), dispatchId, { reason: 'The customer withdrew.' }, userId, new Date());
            const fail = async (dispatchId: number) =>
                await manager().query(
                    `UPDATE dispatches SET route_batch_id = $1, dispatch_status_id = (SELECT dispatch_status_id FROM dispatch_statuses WHERE name = $3) WHERE dispatch_id = $2`,
                    [batchId, dispatchId, failed],
                );

            it('can be asked to cancel, and Inventory confirming cancels it: it stays in its route, Inventory and CRM hear it', async () => {
                const { complaint, rmaId, stop } = await approved();
                await fail(stop.dispatch_id);

                const request = await askToCancel(stop.dispatch_id, complaint.userId);
                await cancel(rmaId, { authorizationRequestId: complaint.authorizationRequestId, cancellationRequestId: request.cancellationRequestId });

                expect(request).toMatchObject({ cancellationStatus: 'cancel_pending', pickupStatus: failed });
                expect((await pickupsOf(rmaId))[0]).toMatchObject({ dispatch_id: stop.dispatch_id, status: 'cancelled', route_batch_id: batchId });
                expect((await statusOf(complaint.complaintId)).authorization_status).toBe('cancelled');
                const toInventory = (await manager().query(
                    `SELECT payload->'data'->>'status' AS status FROM outbound_messages WHERE type = 'dispatch.return_pickup.status_changed' AND payload->'data'->>'rmaId' = $1`, [rmaId],
                )) as { status: string }[];
                expect(toInventory.map((m) => m.status)).toEqual(['cancelled']);
                expect((await outboxOf(complaint.crmCaseId)).map((u) => u.data.status)).toEqual(['authorization_approved', 'pickup_cancelled']);
            });
        });

        describe('the coordinator asks Inventory to cancel (cancel_pending)', () => {
            const ask = async (dispatchId: number, userId: number) =>
                await (requests as unknown as { apply: (...args: unknown[]) => Promise<Record<string, unknown>> }).apply(manager(), dispatchId, { reason: 'The customer withdrew.' }, userId, new Date());

            it('publishes cancel_requested, leaves the pickup as it is, and cancels only when Inventory confirms the same request', async () => {
                const { complaint, rmaId, stop } = await approved();

                const request = await ask(stop.dispatch_id, complaint.userId);

                expect(request).toMatchObject({ cancellationStatus: 'cancel_pending', pickupStatus: 'pickup_scheduled', reasonCode: 'COORD_CANCELLED', alreadyRequested: false });
                expect((await pickupsOf(rmaId))[0].status).toBe('pickup_scheduled');
                const [state] = (await manager().query(
                    `SELECT authorization_status, cancellation_request_id, cancellation_record_version FROM delivery_complaint_cases WHERE delivery_complaint_case_id = $1`,
                    [complaint.complaintId],
                )) as { authorization_status: string; cancellation_request_id: string; cancellation_record_version: number }[];
                expect(state).toEqual({ authorization_status: 'cancel_pending', cancellation_request_id: request.cancellationRequestId, cancellation_record_version: 1 });
                const [queued] = (await manager().query(`SELECT message_id, payload->'data' AS data FROM outbound_messages WHERE type = 'dispatch.return_authorization.cancel_requested' AND payload->'data'->>'rmaId' = $1`, [rmaId])) as { message_id: string; data: Record<string, unknown> }[];
                expect(queued.message_id).toBe(request.cancellationRequestId);
                expect(queued.data).toMatchObject({ complaintId: complaint.complaintId, crmCaseId: complaint.crmCaseId, pickupDispatchId: stop.dispatch_id, recordVersion: 1 });

                // Inventory confirms: the pickup is cancelled, the case ends `cancelled` keeping the request, CRM hears it.
                await cancel(rmaId, { authorizationRequestId: complaint.authorizationRequestId, cancellationRequestId: request.cancellationRequestId });

                expect((await pickupsOf(rmaId))[0].status).toBe('cancelled');
                const [done] = (await manager().query(`SELECT authorization_status, cancellation_request_id FROM delivery_complaint_cases WHERE delivery_complaint_case_id = $1`, [complaint.complaintId])) as { authorization_status: string; cancellation_request_id: string }[];
                expect(done).toEqual({ authorization_status: 'cancelled', cancellation_request_id: request.cancellationRequestId });
                expect((await outboxOf(complaint.crmCaseId)).map((u) => u.data.status)).toEqual(['authorization_approved', 'pickup_cancelled']);
            });

            it('a rejection cannot undo an authorization whose cancellation is pending', async () => {
                const { complaint, stop } = await approved();
                await ask(stop.dispatch_id, complaint.userId);

                const error = await reject(complaint.authorizationRequestId).catch((e: unknown) => e);

                expect((error as RejectedMessageException).reasonCode).toBe('authorization_already_approved');
                expect((await statusOf(complaint.complaintId)).authorization_status).toBe('cancel_pending');
            });

            it('asking twice sends one request', async () => {
                const { complaint, rmaId, stop } = await approved();

                const first = await ask(stop.dispatch_id, complaint.userId);
                const second = await ask(stop.dispatch_id, complaint.userId);

                expect(second).toMatchObject({ cancellationRequestId: first.cancellationRequestId, alreadyRequested: true });
                const rows = (await manager().query(`SELECT 1 FROM outbound_messages WHERE type = 'dispatch.return_authorization.cancel_requested' AND payload->'data'->>'rmaId' = $1`, [rmaId])) as unknown[];
                expect(rows).toHaveLength(1);
            });

            it('the coordinator cannot cancel an approved RMA directly, and a confirmation for another request is rejected', async () => {
                const { complaint, rmaId, stop } = await approved();
                await ask(stop.dispatch_id, complaint.userId);

                // `cancel` opens its own transaction; the spec runs inside one, so it calls the step that runs in the caller's.
                const direct = (cancellations as unknown as { apply: (...args: unknown[]) => Promise<unknown> })
                    .apply(manager(), stop.dispatch_id, { reason: 'Direct.' }, complaint.userId, 'warehouse_return_pickup', new Date());
                await expect(direct).rejects.toMatchObject({ response: { error: 'RMA_CANCELLATION_REQUIRES_INVENTORY' } });
                const error = await cancel(rmaId, { cancellationRequestId: generateMessageId() }).catch((e: unknown) => e);

                expect((error as RejectedMessageException).reasonCode).toBe('ambiguous_correlation');
                expect((await pickupsOf(rmaId))[0].status).toBe('pickup_scheduled');
            });

            it('a pickup without a case (registered by hand, or an RMA without a complaint) is not requestable', async () => {
                const legacy = rma();
                await send(requested(legacy), 1);
                const [{ dispatch_id }] = await pickupsOf(legacy);

                await expect(ask(dispatch_id, 1)).rejects.toThrow(/approved for a complaint|cancelled with PATCH/i);
            });
        });

        it('Inventory can cancel on its own an RMA that did not come from a complaint', async () => {
            const legacy = rma();
            await send(requested(legacy), 1);

            await cancel(legacy, { recordVersion: 2 });

            expect((await pickupsOf(legacy))[0].status).toBe('cancelled');
        });

        it('a rejection cannot follow a cancellation of the same request', async () => {
            const { complaint, rmaId } = await approved();
            await cancel(rmaId);

            const error = await reject(complaint.authorizationRequestId).catch((e: unknown) => e);

            expect((error as RejectedMessageException).reasonCode).toBe('authorization_already_approved');
            expect((await statusOf(complaint.complaintId)).authorization_status).toBe('cancelled');
        });
    });
});
