import { randomBytes, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { DataSource, type EntityManager } from 'typeorm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { TrackedFixtures } from '../../../../../test/helpers/tracked-dispatch.fixtures.js';
import { MessageValidator } from '../../../../plugins/messaging/envelope/message-validator.js';
import { OutboxService } from '../../../messaging/outbound-messages/services/outbox.service.js';
import { ComplaintReturnUpdatesService } from './complaint-return-updates.service.js';
import { ComplaintUpdateOutboxService } from './complaint-update-outbox.service.js';

/**
 * ST-299.3 against PostgreSQL with delivery-dispatch-db migration 036 or later. Skipped unless TEST_DB_PORT is set:
 *   TEST_DB_HOST=localhost TEST_DB_PORT=55432 TEST_DB_USER=postgres TEST_DB_PASSWORD=test TEST_DB_NAME=ddb_test \
 *     npx vitest run complaint-return-updates.postgres
 *
 * The lock of the case and the outbox run over real SQL and really commit. Every row the suite creates is removed afterwards.
 * Run it on its own (not in parallel with the other outbox suites): they share the outbox of the database.
 */
const PORT = process.env.TEST_DB_PORT;
const RUN = randomBytes(4).toString('hex');
const CONTRACTS_DIR = resolve(process.cwd(), 'contracts/messages');
const CHANGED_AT = new Date('2026-11-29T14:20:00.000Z');

describe.skipIf(!PORT)('return updates of a complaint against PostgreSQL (ST-299.3)', () => {
    let dataSource: DataSource;
    let fixtures: TrackedFixtures;
    let service: ComplaintReturnUpdatesService;
    let batchId: number;
    let seq = 0;
    const crmCaseIds: string[] = [];
    const rmaIds: string[] = [];
    const userIds: number[] = [];

    /** An approved case with its return pickup, as ST-308.3 leaves them. */
    const newReturn = async (overrides: { authorizationStatus?: 'approved' | 'cancelled'; withPickup?: boolean } = {}) => {
        const status = overrides.authorizationStatus ?? 'approved';
        const { dispatchId } = await fixtures.create({ status: 'delivered', routeBatchId: batchId, sequence: ++seq });
        const [user] = (await dataSource.query(
            `INSERT INTO users (role_id, full_name, username, password_hash)
             VALUES ((SELECT role_id FROM roles WHERE name = 'coordinator'), 'IT coordinator', $1, 'not-a-real-hash') RETURNING user_id`,
            [`rt-${RUN}-${++seq}`],
        )) as { user_id: number }[];
        userIds.push(user.user_id);
        const crmCaseId = `CRM-${RUN}-${seq}`;
        const rmaId = `RMA-RT-${RUN}-${seq}`;
        crmCaseIds.push(crmCaseId);
        rmaIds.push(rmaId);
        const [created] = (await dataSource.query(
            `INSERT INTO delivery_complaint_cases (
                message_id, source, crm_case_id, case_version, dispatch_id, reason_code, affected_items, opened_at,
                investigation_status, assigned_user_id, assigned_at, investigation_started_at, verdict, decision_reason,
                decided_by_user_id, decided_at, authorization_request_id, rma_id, authorization_status,
                authorization_decided_at, authorization_reason_code
             ) VALUES ($1, 'crm', $2, 3, $3, 'DAMAGED_ITEM', '[{"itemCode":"SKU-1","quantity":1}]'::jsonb, NOW(),
                'decided', $4, NOW(), NOW(), 'request_RMA', 'confirmed damage', $4, NOW(), $5, $6, $7, NOW(), $8)
             RETURNING delivery_complaint_case_id`,
            [randomUUID(), crmCaseId, dispatchId, user.user_id, randomUUID(), rmaId, status, status === 'cancelled' ? 'CUSTOMER_WITHDREW' : null],
        )) as { delivery_complaint_case_id: number }[];
        let pickupId: number | null = null;
        if (overrides.withPickup !== false) {
            const [pickup] = (await dataSource.query(
                `INSERT INTO dispatches (dispatch_type_id, dispatch_status_id, source_order_ref, delivery_address, contact_name, contact_phone,
                        estimated_weight_kg, origin_warehouse_id, version, shipment_ready)
                 VALUES ((SELECT dispatch_type_id FROM dispatch_types WHERE name = 'warehouse_return_pickup'),
                         (SELECT dispatch_status_id FROM dispatch_statuses WHERE name = 'pickup_scheduled'),
                         $1, 'Calle Secreta 123', 'IT contact', '+591 70000000', 1,
                         (SELECT warehouse_id FROM warehouses WHERE active = TRUE AND deleted_at IS NULL ORDER BY warehouse_id LIMIT 1), 1, TRUE)
                 RETURNING dispatch_id`,
                [rmaId],
            )) as { dispatch_id: number }[];
            pickupId = pickup.dispatch_id;
        }
        return { complaintId: created.delivery_complaint_case_id, crmCaseId, rmaId, claimedDispatchId: dispatchId, pickupId: pickupId! };
    };

    const inTransaction = <T>(work: (manager: EntityManager) => Promise<T>): Promise<T> => dataSource.transaction(work);
    const updatesOf = async (crmCaseId: string) =>
        (await dataSource.query(
            `SELECT record_version, payload->'data'->>'status' AS status, payload->'data'->>'rmaId' AS rma_id,
                    payload->'data'->>'pickupDispatchId' AS pickup_dispatch_id
               FROM outbound_messages WHERE crm_case_id = $1 ORDER BY record_version`,
            [crmCaseId],
        )) as { record_version: number; status: string; rma_id: string | null; pickup_dispatch_id: string | null }[];

    beforeAll(async () => {
        dataSource = new DataSource({
            type: 'postgres', host: process.env.TEST_DB_HOST ?? 'localhost', port: Number(PORT),
            username: process.env.TEST_DB_USER, password: process.env.TEST_DB_PASSWORD, database: process.env.TEST_DB_NAME,
        });
        await dataSource.initialize();
        service = new ComplaintReturnUpdatesService(
            new ComplaintUpdateOutboxService(new OutboxService(dataSource, MessageValidator.fromDirectory(CONTRACTS_DIR))),
        );
        fixtures = new TrackedFixtures(dataSource, `RTN${RUN}`);
        const [warehouse] = await fixtures.warehouses();
        batchId = await fixtures.createBatch({
            shiftDate: '2026-11-29', vehicleId: await fixtures.createVehicle(), zoneId: await fixtures.createZone('T'),
            warehouseId: warehouse!.id, status: 'in_execution',
        });
    });

    afterEach(async () => {
        await dataSource.query(`DELETE FROM outbound_messages WHERE crm_case_id = ANY($1::text[])`, [crmCaseIds]);
        await dataSource.query(`DELETE FROM delivery_complaint_cases WHERE crm_case_id = ANY($1::text[])`, [crmCaseIds]);
        await dataSource.query(`DELETE FROM dispatches WHERE source_order_ref = ANY($1::text[])`, [rmaIds]);
        await dataSource.query(`DELETE FROM users WHERE user_id = ANY($1::int[])`, [userIds]);
        crmCaseIds.length = 0;
        rmaIds.length = 0;
        userIds.length = 0;
    });

    afterAll(async () => {
        if (!dataSource?.isInitialized) return;
        await fixtures.cleanup();
        await dataSource.destroy();
    });

    it('finds the case of a return pickup, by the pickup and by the RMA', async () => {
        const fx = await newReturn();

        const byPickup = await inTransaction((manager) => service.lockCaseOfPickup(manager, fx.pickupId));
        const byRma = await inTransaction((manager) => service.lockCaseOfRma(manager, fx.rmaId));

        const expected = { complaintId: fx.complaintId, crmCaseId: fx.crmCaseId, caseVersion: 3, dispatchId: fx.claimedDispatchId, rmaId: fx.rmaId };
        expect(byPickup).toEqual(expected);
        expect(byRma).toEqual(expected);
    });

    it('keeps finding the case while its cancellation is pending, so the pickup keeps advancing and CRM keeps hearing it (ST-308.4)', async () => {
        const fx = await newReturn();
        await dataSource.query(
            `UPDATE delivery_complaint_cases
                SET authorization_status = 'cancel_pending', cancellation_request_id = $2, cancellation_requested_at = NOW(),
                    cancellation_reason_code = 'COORD_CANCELLED', cancellation_record_version = 1
              WHERE delivery_complaint_case_id = $1`,
            [fx.complaintId, randomUUID()],
        );

        const byPickup = await inTransaction((manager) => service.lockCaseOfPickup(manager, fx.pickupId));
        const byRma = await inTransaction((manager) => service.lockCaseOfRma(manager, fx.rmaId));
        const byBatch = await inTransaction(async (manager) => {
            await manager.query(`UPDATE dispatches SET route_batch_id = $1 WHERE dispatch_id = $2`, [batchId, fx.pickupId]);
            return await service.lockCasesOfBatchPickups(manager, batchId);
        });

        expect(byPickup).toMatchObject({ complaintId: fx.complaintId });
        expect(byRma).toMatchObject({ complaintId: fx.complaintId });
        expect(byBatch.get(fx.pickupId)).toMatchObject({ complaintId: fx.complaintId });
        expect(await inTransaction((manager) => service.isRmaCancelled(manager, fx.pickupId))).toBe(false);
    });

    it('tells that Inventory cancelled the RMA only when the case ended cancelled', async () => {
        const cancelled = await newReturn({ authorizationStatus: 'cancelled' });
        const alive = await newReturn();

        expect(await inTransaction((manager) => service.isRmaCancelled(manager, cancelled.pickupId))).toBe(true);
        expect(await inTransaction((manager) => service.isRmaCancelled(manager, alive.pickupId))).toBe(false);
    });

    it('answers null for a pickup without a complaint, a dispatch that is not a pickup and a cancelled authorization', async () => {
        const cancelled = await newReturn({ authorizationStatus: 'cancelled' });
        const lonely = await newReturn({ withPickup: true });
        await dataSource.query(`UPDATE delivery_complaint_cases SET rma_id = NULL, authorization_status = NULL, authorization_reason_code = NULL,
            authorization_decided_at = NULL WHERE delivery_complaint_case_id = $1`, [lonely.complaintId]);

        expect(await inTransaction((manager) => service.lockCaseOfPickup(manager, cancelled.pickupId))).toBeNull();
        expect(await inTransaction((manager) => service.lockCaseOfPickup(manager, lonely.pickupId))).toBeNull();
        expect(await inTransaction((manager) => service.lockCaseOfPickup(manager, cancelled.claimedDispatchId))).toBeNull(); // a delivery
        expect(await inTransaction((manager) => service.lockCaseOfRma(manager, 'RMA-DOES-NOT-EXIST'))).toBeNull();
    });

    it('only a return pickup counts: a delivery that happens to carry the same reference does not find the case', async () => {
        const fx = await newReturn({ withPickup: false });
        const [delivery] = (await dataSource.query(
            `INSERT INTO dispatches (dispatch_type_id, dispatch_status_id, source_order_ref, delivery_address, contact_name, contact_phone,
                    estimated_weight_kg, origin_warehouse_id, version, shipment_ready)
             VALUES ((SELECT dispatch_type_id FROM dispatch_types WHERE name = 'delivery'),
                     (SELECT dispatch_status_id FROM dispatch_statuses WHERE name = 'pending'),
                     $1, 'Calle Secreta 123', 'IT contact', '+591 70000000', 1,
                     (SELECT warehouse_id FROM warehouses WHERE active = TRUE AND deleted_at IS NULL ORDER BY warehouse_id LIMIT 1), 1, TRUE)
             RETURNING dispatch_id`,
            [fx.rmaId],
        )) as { dispatch_id: number }[];

        expect(await inTransaction((manager) => service.lockCaseOfPickup(manager, delivery.dispatch_id))).toBeNull();
    });

    it('holds the case row until the transaction ends, so nothing else can change the case meanwhile', async () => {
        const fx = await newReturn();
        const holder = dataSource.createQueryRunner();
        const other = dataSource.createQueryRunner();
        await holder.connect();
        await other.connect();
        try {
            await holder.startTransaction();
            await service.lockCaseOfPickup(holder.manager, fx.pickupId);

            await other.startTransaction();
            await expect(
                other.query(`SELECT 1 FROM delivery_complaint_cases WHERE delivery_complaint_case_id = $1 FOR UPDATE NOWAIT`, [fx.complaintId]),
            ).rejects.toMatchObject({ code: '55P03' });
            await other.rollbackTransaction();

            await holder.commitTransaction();
            await other.startTransaction();
            await other.query(`SELECT 1 FROM delivery_complaint_cases WHERE delivery_complaint_case_id = $1 FOR UPDATE NOWAIT`, [fx.complaintId]);
            await other.rollbackTransaction();
        } finally {
            await holder.release();
            await other.release();
        }
    });

    it('with NOWAIT, a case that someone else holds fails at once with lock_not_available instead of waiting for it', async () => {
        const fx = await newReturn();
        const holder = dataSource.createQueryRunner();
        const other = dataSource.createQueryRunner();
        await holder.connect();
        await other.connect();
        try {
            await holder.startTransaction();
            await service.lockCaseOfPickup(holder.manager, fx.pickupId);
            await other.startTransaction();

            const startedAt = Date.now();
            await expect(service.lockCaseOfPickup(other.manager, fx.pickupId, { nowait: true })).rejects.toMatchObject({ code: '55P03' });
            expect(Date.now() - startedAt).toBeLessThan(2000);
            await other.rollbackTransaction();

            await holder.commitTransaction();
            await other.startTransaction();
            expect(await service.lockCaseOfPickup(other.manager, fx.pickupId, { nowait: true })).toMatchObject({ complaintId: fx.complaintId });
            await other.rollbackTransaction();
        } finally {
            await holder.release();
            await other.release();
        }
    });

    it('queues the update with the RMA and the pickup, and numbers it after the ones the case already has', async () => {
        const fx = await newReturn();

        await inTransaction(async (manager) => {
            const locked = await service.lockCaseOfPickup(manager, fx.pickupId);
            await service.notify(manager, locked!, 'pickup_planned', CHANGED_AT, { pickupDispatchId: fx.pickupId });
        });
        await inTransaction(async (manager) => {
            const locked = await service.lockCaseOfPickup(manager, fx.pickupId);
            await service.notify(manager, locked!, 'picked_up', CHANGED_AT, { pickupDispatchId: fx.pickupId });
        });

        expect(await updatesOf(fx.crmCaseId)).toEqual([
            { record_version: 1, status: 'pickup_planned', rma_id: fx.rmaId, pickup_dispatch_id: String(fx.pickupId) },
            { record_version: 2, status: 'picked_up', rma_id: fx.rmaId, pickup_dispatch_id: String(fx.pickupId) },
        ]);
    });

    it('gives consecutive versions to concurrent changes of the same pickup, one after the other', async () => {
        const fx = await newReturn();
        const change = (status: 'pickup_planned' | 'picked_up') =>
            inTransaction(async (manager) => {
                const locked = await service.lockCaseOfPickup(manager, fx.pickupId);
                return await service.notify(manager, locked!, status, CHANGED_AT, { pickupDispatchId: fx.pickupId });
            });

        const results = await Promise.all([change('pickup_planned'), change('picked_up'), change('pickup_planned')]);

        expect(results.map((r) => r.recordVersion).sort()).toEqual([1, 2, 3]);
        expect((await updatesOf(fx.crmCaseId)).map((u) => u.record_version)).toEqual([1, 2, 3]);
    });

    it('does not deadlock with a consumer that locks the case and then the pickup, when both follow the same order', async () => {
        const fx = await newReturn();
        // The order of ST-308.3: the case, then the pickup.
        const consumer = () =>
            inTransaction(async (manager) => {
                await manager.query(`SELECT 1 FROM delivery_complaint_cases WHERE delivery_complaint_case_id = $1 FOR UPDATE`, [fx.complaintId]);
                await manager.query(`UPDATE dispatches SET version = version + 1 WHERE dispatch_id = $1`, [fx.pickupId]);
            });
        // The order of a driver that reports the pickup: the case first (this service), then the pickup.
        const driver = () =>
            inTransaction(async (manager) => {
                const locked = await service.lockCaseOfPickup(manager, fx.pickupId);
                await manager.query(`UPDATE dispatches SET version = version + 1 WHERE dispatch_id = $1`, [fx.pickupId]);
                await service.notify(manager, locked!, 'picked_up', CHANGED_AT, { pickupDispatchId: fx.pickupId });
            });

        await expect(Promise.all(Array.from({ length: 6 }, (_, i) => (i % 2 === 0 ? consumer() : driver())))).resolves.toHaveLength(6);
        expect((await updatesOf(fx.crmCaseId)).map((u) => u.record_version)).toEqual([1, 2, 3]);
    });

    it('locks, in one read, the cases of every return pickup of a batch, by pickup, and only the approved ones', async () => {
        const first = await newReturn();
        const second = await newReturn();
        const cancelled = await newReturn({ authorizationStatus: 'cancelled' });
        const elsewhere = await newReturn();
        await dataSource.query(`UPDATE dispatches SET route_batch_id = $1 WHERE dispatch_id = ANY($2::int[])`, [batchId, [first.pickupId, second.pickupId, cancelled.pickupId]]);

        const cases = await inTransaction((manager) => service.lockCasesOfBatchPickups(manager, batchId));

        expect([...cases.keys()].sort((a, b) => a - b)).toEqual([first.pickupId, second.pickupId].sort((a, b) => a - b));
        expect(cases.get(first.pickupId)).toMatchObject({ complaintId: first.complaintId, rmaId: first.rmaId });
        expect(cases.has(elsewhere.pickupId)).toBe(false);
        expect(cases.has(cancelled.pickupId)).toBe(false);
    });

    it('holds the cases of the batch until the transaction ends', async () => {
        const fx = await newReturn();
        await dataSource.query(`UPDATE dispatches SET route_batch_id = $1 WHERE dispatch_id = $2`, [batchId, fx.pickupId]);
        const holder = dataSource.createQueryRunner();
        const other = dataSource.createQueryRunner();
        await holder.connect();
        await other.connect();
        try {
            await holder.startTransaction();
            await service.lockCasesOfBatchPickups(holder.manager, batchId);
            await other.startTransaction();
            await expect(
                other.query(`SELECT 1 FROM delivery_complaint_cases WHERE delivery_complaint_case_id = $1 FOR UPDATE NOWAIT`, [fx.complaintId]),
            ).rejects.toMatchObject({ code: '55P03' });
            await other.rollbackTransaction();
            await holder.rollbackTransaction();
        } finally {
            await holder.release();
            await other.release();
        }
    });

    describe('the reason of a pickup that could not be collected', () => {
        const incidentCodes: string[] = [];
        const addIncident = async (dispatchId: number, code: string, createdAt: string) => {
            const [reason] = (await dataSource.query(
                `INSERT INTO incident_reasons (code, name) VALUES ($1, $2) RETURNING incident_reason_id`,
                [code, `IT reason ${code}`],
            )) as { incident_reason_id: number }[];
            incidentCodes.push(code);
            await dataSource.query(
                `INSERT INTO dispatch_incidents (dispatch_incident_id, dispatch_id, incident_reason_id, created_at) VALUES ($1, $2, $3, $4)`,
                [randomUUID(), dispatchId, reason.incident_reason_id, createdAt],
            );
        };
        afterEach(async () => {
            await dataSource.query(`DELETE FROM dispatch_incidents WHERE incident_reason_id IN (SELECT incident_reason_id FROM incident_reasons WHERE code = ANY($1::text[]))`, [incidentCodes]);
            await dataSource.query(`DELETE FROM incident_reasons WHERE code = ANY($1::text[]) AND name LIKE 'IT reason %'`, [incidentCodes]);
            incidentCodes.length = 0;
        });

        it('is the code of the latest incident, in the shape of the contract', async () => {
            const fx = await newReturn();
            await addIncident(fx.pickupId, `IT-OLD-${RUN}`, '2026-11-29T10:00:00Z');
            await addIncident(fx.pickupId, `IT-ABSENT-${RUN}`, '2026-11-29T11:00:00Z');

            expect(await inTransaction((manager) => service.pickupFailureReason(manager, fx.pickupId))).toBe(`IT_ABSENT_${RUN.toUpperCase()}`);
        });

        it('is the generic one when no incident has reached Dispatch yet', async () => {
            const fx = await newReturn();

            expect(await inTransaction((manager) => service.pickupFailureReason(manager, fx.pickupId))).toBe('PICKUP_NOT_COLLECTED');
        });

        it('is the generic one when the code of the incident does not fit the contract', async () => {
            const fx = await newReturn();
            await addIncident(fx.pickupId, 'Z', '2026-11-29T10:00:00Z');

            expect(await inTransaction((manager) => service.pickupFailureReason(manager, fx.pickupId))).toBe('PICKUP_NOT_COLLECTED');
        });
    });

    it('leaves no update behind when the change rolls back after queuing it', async () => {
        const fx = await newReturn();

        await expect(
            inTransaction(async (manager) => {
                const locked = await service.lockCaseOfPickup(manager, fx.pickupId);
                await service.notify(manager, locked!, 'picked_up', CHANGED_AT, { pickupDispatchId: fx.pickupId });
                throw new Error('the change failed after queuing');
            }),
        ).rejects.toThrow('the change failed after queuing');

        expect(await updatesOf(fx.crmCaseId)).toEqual([]);
        const [{ outbound_record_version }] = (await dataSource.query(
            `SELECT outbound_record_version FROM delivery_complaint_cases WHERE delivery_complaint_case_id = $1`, [fx.complaintId],
        )) as { outbound_record_version: number }[];
        expect(outbound_record_version).toBe(0);
    });
});
