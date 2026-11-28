import { randomBytes, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { DataSource, type EntityManager } from 'typeorm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { TrackedFixtures } from '../../../../../test/helpers/tracked-dispatch.fixtures.js';
import { MessageValidator } from '../../../../plugins/messaging/envelope/message-validator.js';
import { OutboxService } from '../../../messaging/outbound-messages/services/outbox.service.js';
import { ComplaintUpdateOutboxService } from './complaint-update-outbox.service.js';

/**
 * ST-299.2 against PostgreSQL with the delivery-dispatch-db schema loaded (migration 035 or later). Skipped unless
 * TEST_DB_PORT is set:
 *   TEST_DB_HOST=localhost TEST_DB_PORT=55432 TEST_DB_USER=postgres TEST_DB_PASSWORD=test TEST_DB_NAME=ddb_test \
 *     npx vitest run complaint-update-outbox.postgres
 *
 * The real service and outbox run over real SQL and really commit. Every row the suite creates is removed afterwards.
 */
const PORT = process.env.TEST_DB_PORT;
const RUN = randomBytes(4).toString('hex');
const CONTRACTS_DIR = resolve(process.cwd(), 'contracts/messages');
const CHANGED_AT = new Date('2026-11-28T14:20:00.000Z');

describe.skipIf(!PORT)('complaint updates in the outbox against PostgreSQL (ST-299.2)', () => {
    let dataSource: DataSource;
    let fixtures: TrackedFixtures;
    let service: ComplaintUpdateOutboxService;
    let batchId: number;
    let caseSeq = 0;
    const crmCaseIds: string[] = [];

    const newCase = async (): Promise<{ complaintId: number; crmCaseId: string; caseVersion: number; dispatchId: number }> => {
        const crmCaseId = `CRM-${RUN}-${++caseSeq}`;
        crmCaseIds.push(crmCaseId);
        const { dispatchId } = await fixtures.create({ status: 'delivered', routeBatchId: batchId, sequence: caseSeq });
        const [{ delivery_complaint_case_id }] = (await dataSource.query(
            `INSERT INTO delivery_complaint_cases (message_id, source, crm_case_id, case_version, dispatch_id, reason_code, affected_items, opened_at)
             VALUES ($1, 'crm', $2, 3, $3, 'DAMAGED_ITEM', '[{"itemCode":"SKU-1","quantity":1}]'::jsonb, NOW())
             RETURNING delivery_complaint_case_id`,
            [randomUUID(), crmCaseId, dispatchId],
        )) as { delivery_complaint_case_id: number }[];
        return { complaintId: delivery_complaint_case_id, crmCaseId, caseVersion: 3, dispatchId };
    };

    /** What a case command does: lock the case row, then queue the update, in one transaction. */
    const lockAndRecord = async (manager: EntityManager, complaint: Awaited<ReturnType<typeof newCase>>, status: 'under_investigation' | 'no_return_required') => {
        await manager.query(`SELECT 1 FROM delivery_complaint_cases WHERE delivery_complaint_case_id = $1 FOR UPDATE`, [complaint.complaintId]);
        return await service.record(manager, complaint, status, CHANGED_AT);
    };

    const outboxOf = async (crmCaseId: string) =>
        (await dataSource.query(
            `SELECT record_version, status, payload->'data'->>'status' AS public_status
               FROM outbound_messages WHERE crm_case_id = $1 ORDER BY record_version`,
            [crmCaseId],
        )) as { record_version: number; status: string; public_status: string }[];
    const counterOf = async (complaintId: number): Promise<number> =>
        ((await dataSource.query(`SELECT outbound_record_version FROM delivery_complaint_cases WHERE delivery_complaint_case_id = $1`, [complaintId])) as { outbound_record_version: number }[])[0]
            .outbound_record_version;

    beforeAll(async () => {
        dataSource = new DataSource({
            type: 'postgres', host: process.env.TEST_DB_HOST ?? 'localhost', port: Number(PORT),
            username: process.env.TEST_DB_USER, password: process.env.TEST_DB_PASSWORD, database: process.env.TEST_DB_NAME,
        });
        await dataSource.initialize();
        service = new ComplaintUpdateOutboxService(new OutboxService(dataSource, MessageValidator.fromDirectory(CONTRACTS_DIR)));
        fixtures = new TrackedFixtures(dataSource, `CUO${RUN}`);
        const [warehouse] = await fixtures.warehouses();
        batchId = await fixtures.createBatch({
            shiftDate: '2026-11-28', vehicleId: await fixtures.createVehicle(), zoneId: await fixtures.createZone('U'),
            warehouseId: warehouse!.id, status: 'in_execution',
        });
    });

    afterEach(async () => {
        await dataSource.query(`DELETE FROM outbound_messages WHERE crm_case_id = ANY($1::text[])`, [crmCaseIds]);
        await dataSource.query(`DELETE FROM delivery_complaint_cases WHERE crm_case_id = ANY($1::text[])`, [crmCaseIds]);
        crmCaseIds.length = 0;
    });

    afterAll(async () => {
        if (!dataSource?.isInitialized) return;
        await fixtures.cleanup();
        await dataSource.destroy();
    });

    it('gives consecutive versions to consecutive changes and queues each one pending', async () => {
        const complaint = await newCase();

        for (let i = 0; i < 3; i++) await dataSource.transaction((manager) => lockAndRecord(manager, complaint, 'under_investigation'));

        expect((await outboxOf(complaint.crmCaseId)).map((row) => row.record_version)).toEqual([1, 2, 3]);
        expect((await outboxOf(complaint.crmCaseId)).every((row) => row.status === 'pending')).toBe(true);
        expect(await counterOf(complaint.complaintId)).toBe(3);
    });

    it('never gives the same version to two concurrent changes of the same case', async () => {
        const complaint = await newCase();

        const results = await Promise.all([
            dataSource.transaction((manager) => lockAndRecord(manager, complaint, 'under_investigation')),
            dataSource.transaction((manager) => lockAndRecord(manager, complaint, 'no_return_required')),
        ]);

        expect(results.map((r) => r.recordVersion).sort()).toEqual([1, 2]);
        expect((await outboxOf(complaint.crmCaseId)).map((row) => row.record_version)).toEqual([1, 2]);
        expect(await counterOf(complaint.complaintId)).toBe(2);
    });

    it('leaves neither an orphan update nor a spent version when the change rolls back', async () => {
        const complaint = await newCase();

        await expect(
            dataSource.transaction(async (manager) => {
                await lockAndRecord(manager, complaint, 'no_return_required');
                throw new Error('the change failed after queuing');
            }),
        ).rejects.toThrow('the change failed after queuing');

        expect(await outboxOf(complaint.crmCaseId)).toEqual([]);
        expect(await counterOf(complaint.complaintId)).toBe(0);
    });

    it('keeps the cases apart: each one has its own counter', async () => {
        const first = await newCase();
        const second = await newCase();

        await dataSource.transaction((manager) => lockAndRecord(manager, first, 'under_investigation'));
        await dataSource.transaction((manager) => lockAndRecord(manager, first, 'no_return_required'));
        await dataSource.transaction((manager) => lockAndRecord(manager, second, 'under_investigation'));

        expect((await outboxOf(first.crmCaseId)).map((row) => row.record_version)).toEqual([1, 2]);
        expect((await outboxOf(second.crmCaseId)).map((row) => row.record_version)).toEqual([1]);
    });
});
