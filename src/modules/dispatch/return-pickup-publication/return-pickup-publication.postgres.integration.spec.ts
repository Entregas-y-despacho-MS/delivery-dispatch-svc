import { randomBytes, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { DataSource } from 'typeorm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { TrackedFixtures } from '../../../../test/helpers/tracked-dispatch.fixtures.js';
import { MessageValidator } from '../../../plugins/messaging/envelope/message-validator.js';
import { generateMessageId } from '../../../plugins/messaging/envelope/uuid-v7.js';
import { OutboxService } from '../../messaging/outbound-messages/services/outbox.service.js';
import { ReturnPickupPublicationService } from './return-pickup-publication.service.js';

/**
 * ST-308.4 against PostgreSQL with the delivery-dispatch-db schema loaded (migration 038 or later). Skipped unless TEST_DB_PORT is
 * set:
 *   TEST_DB_HOST=localhost TEST_DB_PORT=55432 TEST_DB_USER=postgres TEST_DB_PASSWORD=test TEST_DB_NAME=ddb_test \
 *     npx vitest run return-pickup-publication.postgres
 *
 * The real service and outbox run over real SQL and really commit. Every row the suite creates is removed afterwards.
 */
const PORT = process.env.TEST_DB_PORT;
const RUN = randomBytes(4).toString('hex');
const CONTRACTS_DIR = resolve(process.cwd(), 'contracts/messages');
const AT = new Date('2026-11-29T15:00:00.000Z');

describe.skipIf(!PORT)('return pickup messages to Inventory against PostgreSQL (ST-308.4)', () => {
    let dataSource: DataSource;
    let fixtures: TrackedFixtures;
    let service: ReturnPickupPublicationService;
    let batchId: number;
    let counter = 0;
    const rmaIds: string[] = [];
    const userIds: number[] = [];

    /** A return pickup, optionally the one of an approved complaint case. */
    const newPickup = async (options: { complaint?: boolean; manual?: boolean } = {}) => {
        const rmaId = options.manual ? `MANUAL-DSP-${RUN}-${++counter}` : `RMA-IT-${RUN}-${++counter}`;
        rmaIds.push(rmaId);
        const [{ dispatch_id }] = (await dataSource.query(
            `INSERT INTO dispatches (dispatch_type_id, dispatch_status_id, source_order_ref, delivery_address, tracking_code)
             VALUES ((SELECT dispatch_type_id FROM dispatch_types WHERE name = 'warehouse_return_pickup'),
                     (SELECT dispatch_status_id FROM dispatch_statuses WHERE name = 'pickup_scheduled'), $1, 'Av. Siempre Viva 123', next_tracking_code())
             RETURNING dispatch_id`,
            [rmaId],
        )) as { dispatch_id: number }[];
        let crmCaseId: string | null = null;
        if (options.complaint) {
            const delivered = await fixtures.create({ status: 'delivered', routeBatchId: batchId, sequence: ++counter });
            const [user] = (await dataSource.query(
                `INSERT INTO users (role_id, full_name, username, password_hash)
                 VALUES ((SELECT role_id FROM roles WHERE name = 'coordinator'), 'IT coordinator', $1, 'not-a-real-hash') RETURNING user_id`,
                [`it-${RUN}-${++counter}`],
            )) as { user_id: number }[];
            userIds.push(user.user_id);
            crmCaseId = `CRM-${RUN}-${counter}`;
            await dataSource.query(
                `INSERT INTO delivery_complaint_cases (
                    message_id, source, crm_case_id, case_version, dispatch_id, reason_code, affected_items, opened_at,
                    investigation_status, assigned_user_id, assigned_at, investigation_started_at, verdict, decision_reason,
                    decided_by_user_id, decided_at, authorization_request_id, rma_id, authorization_status, authorization_decided_at)
                 VALUES ($1, 'crm', $2, 3, $3, 'DAMAGED_ITEM', '[{"itemCode":"SKU-1","quantity":1}]'::jsonb, NOW(),
                    'decided', $4, NOW(), NOW(), 'request_RMA', 'confirmed damage', $4, NOW(), $5, $6, 'approved', NOW())`,
                [randomUUID(), crmCaseId, delivered.dispatchId, user.user_id, generateMessageId(), rmaId], // the request id is the messageId of the request: a UUID v7
            );
        }
        return { pickupDispatchId: dispatch_id, rmaId, crmCaseId };
    };

    const queuedOf = async (rmaId: string) =>
        (await dataSource.query(
            `SELECT message_id, type, status, payload->'data' AS data FROM outbound_messages
              WHERE payload->'data'->>'rmaId' = $1 ORDER BY (payload->'data'->>'recordVersion')::int, created_at`,
            [rmaId],
        )) as { message_id: string; type: string; status: string; data: Record<string, unknown> }[];
    const versionOf = async (pickupDispatchId: number): Promise<number> =>
        ((await dataSource.query(`SELECT return_pickup_record_version AS v FROM dispatches WHERE dispatch_id = $1`, [pickupDispatchId])) as { v: number }[])[0].v;

    beforeAll(async () => {
        dataSource = new DataSource({
            type: 'postgres', host: process.env.TEST_DB_HOST ?? 'localhost', port: Number(PORT),
            username: process.env.TEST_DB_USER, password: process.env.TEST_DB_PASSWORD, database: process.env.TEST_DB_NAME,
        });
        await dataSource.initialize();
        service = new ReturnPickupPublicationService(new OutboxService(dataSource, MessageValidator.fromDirectory(CONTRACTS_DIR)));
        fixtures = new TrackedFixtures(dataSource, `RPP${RUN}`);
        const [warehouse] = await fixtures.warehouses();
        batchId = await fixtures.createBatch({
            shiftDate: '2026-11-29', vehicleId: await fixtures.createVehicle(), zoneId: await fixtures.createZone('P'),
            warehouseId: warehouse!.id, status: 'in_execution',
        });
    });

    afterEach(async () => {
        if (rmaIds.length === 0) return;
        await dataSource.query(`DELETE FROM outbound_messages WHERE payload->'data'->>'rmaId' = ANY($1::text[])`, [rmaIds]);
        await dataSource.query(`DELETE FROM delivery_complaint_cases WHERE rma_id = ANY($1::text[])`, [rmaIds]);
        await dataSource.query(`DELETE FROM dispatches WHERE source_order_ref = ANY($1::text[])`, [rmaIds]);
        rmaIds.length = 0;
    });

    afterAll(async () => {
        if (!dataSource?.isInitialized) return;
        await fixtures.cleanup();
        if (userIds.length > 0) await dataSource.query(`DELETE FROM users WHERE user_id = ANY($1::int[])`, [userIds]);
        await dataSource.destroy();
    });

    it('queues status_changed pending in the outbox, tied to the same complaint, RMA and pickup', async () => {
        const pickup = await newPickup({ complaint: true });

        const version = await dataSource.transaction((manager) =>
            service.publishStatus(manager, { pickupDispatchId: pickup.pickupDispatchId, status: 'planned', changedAt: AT }));

        expect(version).toBe(1);
        const [message, ...more] = await queuedOf(pickup.rmaId);
        expect(more).toEqual([]);
        expect(message).toMatchObject({ type: 'dispatch.return_pickup.status_changed', status: 'pending' });
        expect(message.data).toMatchObject({ rmaId: pickup.rmaId, pickupDispatchId: pickup.pickupDispatchId, recordVersion: 1, status: 'planned', crmCaseId: pickup.crmCaseId });
        expect(message.data).toHaveProperty('complaintId');
        expect(message.data).toHaveProperty('authorizationRequestId');
        expect(await versionOf(pickup.pickupDispatchId)).toBe(1);
    });

    it('an RMA that did not come from a complaint is told without the complaint fields', async () => {
        const pickup = await newPickup();

        await dataSource.transaction((manager) => service.publishStatus(manager, { pickupDispatchId: pickup.pickupDispatchId, status: 'picked_up', changedAt: AT }));

        const [message] = await queuedOf(pickup.rmaId);
        expect(message.data).not.toHaveProperty('complaintId');
        expect(message.data).not.toHaveProperty('crmCaseId');
    });

    it('status_changed and exception_reported share one increasing sequence per pickup', async () => {
        const pickup = await newPickup({ complaint: true });
        const { pickupDispatchId } = pickup;

        await dataSource.transaction((manager) => service.publishStatus(manager, { pickupDispatchId, status: 'planned', changedAt: AT }));
        await dataSource.transaction((manager) => service.publishStatus(manager, { pickupDispatchId, status: 'picked_up', changedAt: AT }));
        await dataSource.transaction((manager) => service.publishException(manager, {
            pickupDispatchId, incidentId: randomUUID(), reasonCode: 'QUANTITY_MISMATCH', nextStep: 'await_new_instructions', reportedAt: AT,
            items: [{ packageId: 'PKG-1', expectedQuantity: 2, observedQuantity: 1 }],
        }));

        expect((await queuedOf(pickup.rmaId)).map((m) => [m.type.split('.').pop(), m.data.recordVersion])).toEqual([
            ['status_changed', 1], ['status_changed', 2], ['exception_reported', 3],
        ]);
        expect(await versionOf(pickupDispatchId)).toBe(3);
    });

    it('two concurrent changes of the same pickup never share a version', async () => {
        const pickup = await newPickup({ complaint: true });
        const { pickupDispatchId } = pickup;

        const results = await Promise.all([
            dataSource.transaction((manager) => service.publishStatus(manager, { pickupDispatchId, status: 'planned', changedAt: AT })),
            dataSource.transaction((manager) => service.publishStatus(manager, { pickupDispatchId, status: 'picked_up', changedAt: AT })),
        ]);

        expect([...results].sort()).toEqual([1, 2]);
        expect((await queuedOf(pickup.rmaId)).map((m) => m.data.recordVersion)).toEqual([1, 2]);
        expect(await versionOf(pickupDispatchId)).toBe(2);
    });

    it('a rollback leaves neither an orphan message nor a spent version', async () => {
        const pickup = await newPickup({ complaint: true });
        const { pickupDispatchId } = pickup;

        await expect(
            dataSource.transaction(async (manager) => {
                await service.publishStatus(manager, { pickupDispatchId, status: 'arrived', changedAt: AT });
                throw new Error('the change failed after queuing');
            }),
        ).rejects.toThrow('the change failed after queuing');

        expect(await queuedOf(pickup.rmaId)).toEqual([]);
        expect(await versionOf(pickupDispatchId)).toBe(0);
        // The next change gets version 1 again.
        expect(await dataSource.transaction((manager) => service.publishStatus(manager, { pickupDispatchId, status: 'arrived', changedAt: AT }))).toBe(1);
    });

    it('a message that does not fit its contract rolls the whole change back, version included', async () => {
        const pickup = await newPickup({ complaint: true });
        const { pickupDispatchId } = pickup;

        // `cancelled` needs a reason code.
        await expect(dataSource.transaction((manager) => service.publishStatus(manager, { pickupDispatchId, status: 'cancelled', changedAt: AT }))).rejects.toThrow();

        expect(await queuedOf(pickup.rmaId)).toEqual([]);
        expect(await versionOf(pickupDispatchId)).toBe(0);
    });

    it('a pickup registered by hand is not told to Inventory and keeps its counter at 0', async () => {
        const pickup = await newPickup({ manual: true });

        const version = await dataSource.transaction((manager) => service.publishStatus(manager, { pickupDispatchId: pickup.pickupDispatchId, status: 'planned', changedAt: AT }));

        expect(version).toBeNull();
        expect(await queuedOf(pickup.rmaId)).toEqual([]);
        expect(await versionOf(pickup.pickupDispatchId)).toBe(0);
    });

    it('cancel_requested is queued with the request id as its message id', async () => {
        const pickup = await newPickup({ complaint: true });
        const [row] = (await dataSource.query(
            `SELECT delivery_complaint_case_id AS id, authorization_request_id AS auth, dispatch_id FROM delivery_complaint_cases WHERE rma_id = $1`,
            [pickup.rmaId],
        )) as { id: number; auth: string; dispatch_id: number }[];

        const result = await dataSource.transaction((manager) => service.publishCancelRequested(manager, {
            complaint: { authorizationRequestId: row.auth, complaintId: row.id, crmCaseId: pickup.crmCaseId!, dispatchId: row.dispatch_id, rmaId: pickup.rmaId },
            pickupDispatchId: pickup.pickupDispatchId, reasonCode: 'CUSTOMER_WITHDREW', requestedAt: AT,
        }));

        const [message] = await queuedOf(pickup.rmaId);
        expect(message.message_id).toBe(result.cancellationRequestId);
        expect(message).toMatchObject({ type: 'dispatch.return_authorization.cancel_requested', status: 'pending' });
        expect(message.data).toMatchObject({ cancellationRequestId: result.cancellationRequestId, recordVersion: 1, reasonCode: 'CUSTOMER_WITHDREW' });
        expect(await versionOf(pickup.pickupDispatchId)).toBe(0); // its version belongs to the RMA, not to the pickup
    });
});
