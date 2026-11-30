// ST-387.2 (ES-387, KPI 7) — HTTP/PostgreSQL acceptance checks for GET /reports/rma-receipts, and that it does not share a
// clock with GET /reports/pickup-appointments.
//
// The facts are the ones `rma_return_cycles` (ST-387.1) reads: the approval event of the return pickup, the receipt of the warehouse
// and the complaint of the CRM. Moments of the past are set by hand so every day count is exact. Everything carries a per-run prefix.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module.js';
import { AppConfig } from '../src/config/services/app.config.js';
import { HttpExceptionFilter } from '../src/shared/filters/index.js';
import { hashPassword } from '../src/shared/utils/crypto.util.js';
import { withEventPurge } from './helpers/purge-append-only-events.js';

type Actor = 'coordinator' | 'supervisor' | 'driver';
type Query = Record<string, string | number | undefined>;

const APRIL = { from: '2019-04-01', to: '2019-04-30' };
const day = (month: string, d: string, time = '10:00:00') => `2019-${month}-${d}T${time}.000Z`;

describe('GET /reports/rma-receipts (e2e, ST-387.2)', () => {
    let app: INestApplication;
    let db: DataSource;
    let apiPrefix: string;
    const tokens: Record<Actor, string> = { coordinator: '', supervisor: '', driver: '' };
    const run = Date.now().toString(36).toUpperCase();
    const tag = `RM${run}`;
    const rmaId = (name: string) => `${tag}-${name}`;
    const receiptIds: string[] = [];
    const statusIds: Record<string, number> = {};
    let returnTypeId = 0;
    let coordinatorId = 0;
    let warehouseId = 0;

    const get = (actor: Actor | null, path: string, query: Query) => {
        const req = request(app.getHttpServer()).get(`/${apiPrefix}/reports/${path}`).query(query);
        return actor ? req.set('Authorization', `Bearer ${tokens[actor]}`) : req;
    };
    const report = async (query: Query = APRIL) => {
        const res = await get('coordinator', 'rma-receipts', query);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        return res.body;
    };
    const event = async (dispatchId: number, type: string, metadata: object, createdAt: string) =>
        await db.query(`INSERT INTO dispatch_events (dispatch_id, event_type, metadata, created_at) VALUES ($1, $2, $3::jsonb, $4)`, [dispatchId, type, JSON.stringify(metadata), createdAt]);

    interface Rma {
        name: string;
        status?: string;
        approvedAt: string | null;
        /** First physical receipt of the warehouse. */
        receivedAt?: string;
        receivedResult?: 'complete' | 'with_differences' | 'rejected';
        cancelledAt?: string;
        crm?: boolean;
    }

    const rma = async (r: Rma): Promise<number> => {
        const [{ dispatch_id: id }] = await db.query(
            `INSERT INTO dispatches (dispatch_type_id, dispatch_status_id, destination_warehouse_id, source_order_ref, delivery_address)
             VALUES ($1, $2, $3, $4, 'Calle e2e ST-387.2') RETURNING dispatch_id`,
            [returnTypeId, statusIds[r.status ?? 'pending'], warehouseId, rmaId(r.name)],
        );
        if (r.approvedAt) await event(id, 'created_from_rma', { rmaId: rmaId(r.name), approvedAt: r.approvedAt }, r.approvedAt);
        if (r.cancelledAt) await event(id, 'cancelled_from_rma', { rmaId: rmaId(r.name), cancelledAt: r.cancelledAt }, r.cancelledAt);
        if (r.receivedAt) {
            const receiptId = `${tag}-REC-${r.name}`;
            receiptIds.push(receiptId);
            await db.query(
                `INSERT INTO warehouse_receipts (receipt_id, dispatch_id, reference_type, reference_id, result, received_at, record_version, status)
                 VALUES ($1, $2, 'rma', $3, $4, $5, 1, 'applied')`,
                [receiptId, id, rmaId(r.name), r.receivedResult ?? 'complete', r.receivedAt],
            );
        }
        if (r.crm) {
            await db.query(
                `INSERT INTO delivery_complaint_cases (message_id, source, crm_case_id, case_version, dispatch_id, reason_code, affected_items, opened_at, rma_id,
                        investigation_status, investigation_started_at, assigned_user_id, assigned_at, verdict, decided_at, decided_by_user_id, decision_reason)
                 VALUES (gen_random_uuid(), 'crm', $1, 1, $2, 'DAMAGED', '[{"itemId":"SKU-E2E"}]'::jsonb, $3, $4,
                        'decided', $3, $5, $3, 'request_RMA', $3, $5, 'Prueba e2e')`,
                [`${tag}-CRM-${r.name}`, id, r.approvedAt, rmaId(r.name), coordinatorId],
            );
        }
        return id;
    };
    /** A receipt that matches no pickup (the warehouse reports an RMA this system never approved). */
    const orphanReceipt = async (name: string, receivedAt: string) => {
        const receiptId = `${tag}-REC-${name}`;
        receiptIds.push(receiptId);
        await db.query(
            `INSERT INTO warehouse_receipts (receipt_id, dispatch_id, reference_type, reference_id, result, received_at, record_version, status)
             VALUES ($1, NULL, 'rma', $2, 'rejected', $3, 1, 'orphan')`,
            [receiptId, rmaId(name), receivedAt],
        );
    };

    const item = (body: { data: any[] }, name: string) => body.data.find((row) => row.rmaId === rmaId(name));

    beforeAll(async () => {
        const moduleRef: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
        app = moduleRef.createNestApplication();
        apiPrefix = app.get(AppConfig).apiPrefix;
        app.setGlobalPrefix(apiPrefix);
        app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true, transformOptions: { enableImplicitConversion: false } }));
        app.useGlobalFilters(new HttpExceptionFilter());
        await app.init();
        db = moduleRef.get(DataSource);

        const passwordHash = await hashPassword('E2eTest1234');
        for (const actor of ['coordinator', 'supervisor', 'driver'] as const) {
            const [{ role_id: roleId }] = await db.query(`SELECT role_id FROM roles WHERE name = $1`, [actor]);
            const username = `e2e_rm_${actor}_${run}`;
            const [{ user_id: userId }] = await db.query(
                `INSERT INTO users (role_id, full_name, username, password_hash, requires_pwd_change) VALUES ($1, $2, $3, $4, false) RETURNING user_id`,
                [roleId, `ST-387.2 ${actor} ${run}`, username, passwordHash],
            );
            if (actor === 'coordinator') coordinatorId = userId;
            const login = await request(app.getHttpServer()).post(`/${apiPrefix}/auth/login`).send({ username, password: 'E2eTest1234' });
            expect(login.status, `login ${actor}`).toBe(200);
            tokens[actor] = login.body.accessToken as string;
        }
        for (const row of await db.query(`SELECT dispatch_status_id, name FROM dispatch_statuses`)) statusIds[row.name] = row.dispatch_status_id;
        [{ dispatch_type_id: returnTypeId }] = await db.query(`SELECT dispatch_type_id FROM dispatch_types WHERE name = 'warehouse_return_pickup'`);
        [{ warehouse_id: warehouseId }] = await db.query(
            `INSERT INTO warehouses (code, name, address, latitude, longitude, reception_start_time, reception_end_time)
             VALUES ($1, $2, 'Dirección E2E', -16.5, -68.15, '08:00', '18:00') RETURNING warehouse_id`, [`W387R${run}`, `E2E387R ${run}`]);

        // ── April 2019: four received (2, 4, 6 and 10 days), two open, one failed, one cancelled, one receipt with no approval ──
        await rma({ name: 'A', approvedAt: day('04', '01'), receivedAt: day('04', '03'), status: 'delivered' });
        await rma({ name: 'B', approvedAt: day('04', '02'), receivedAt: day('04', '06'), receivedResult: 'with_differences', status: 'delivered' });
        await rma({ name: 'C', approvedAt: day('04', '03'), receivedAt: day('04', '09'), receivedResult: 'rejected', status: 'delivered' });
        await rma({ name: 'D', approvedAt: day('04', '04'), receivedAt: day('04', '14'), status: 'delivered' });
        await rma({ name: 'OPEN1', approvedAt: day('04', '05') });
        await rma({ name: 'OPEN2', approvedAt: day('04', '06'), status: 'picked_up_in_transit' });
        await rma({ name: 'FAILED', approvedAt: day('04', '07'), status: 'incident' });
        await rma({ name: 'CANCELLED', approvedAt: day('04', '05'), cancelledAt: day('04', '08'), status: 'cancelled' });
        await orphanReceipt('NO-APPROVAL', day('04', '09'));
    });

    afterAll(async () => {
        if (db?.isInitialized) {
            await withEventPurge(db, { dispatchRefs: [`${tag}%`], userNames: [`e2e_rm_%_${run}`] }, async (manager) => {
                await manager.query(`DELETE FROM delivery_complaint_cases WHERE crm_case_id LIKE $1`, [`${tag}%`]);
                await manager.query(`DELETE FROM operational_alerts WHERE dispatch_id IN (SELECT dispatch_id FROM dispatches WHERE source_order_ref LIKE $1)`, [`${tag}%`]);
                await manager.query(`DELETE FROM warehouse_receipts WHERE receipt_id = ANY($1::text[])`, [receiptIds]);
                await manager.query(`DELETE FROM dispatches WHERE source_order_ref LIKE $1`, [`${tag}%`]);
                await manager.query(`DELETE FROM warehouses WHERE warehouse_id = $1`, [warehouseId]);
                await manager.query(`DELETE FROM users WHERE username LIKE $1`, [`e2e_rm_%_${run}`]);
            });
        }
        await app?.close();
    });

    it('the median of an even number of received RMA is the mean of the two middle ones', async () => {
        const body = await report();
        // 2, 4, 6 and 10 days: (4 + 6) / 2
        expect(body).toMatchObject({ kpiCode: 'rma_receipt_median_days', value: 5, n: 4, receivedCount: 4, unavailableReason: null, dateBasis: 'received_at_or_approved_at' });
        expect([item(body, 'A'), item(body, 'B'), item(body, 'C'), item(body, 'D')].map((row) => row?.days)).toEqual([2, 4, 6, 10]);
    });

    it('the open, failed and cancelled ones come beside the median with quantity and age, and never enter it', async () => {
        const body = await report();
        expect(body.open).toMatchObject({ count: 2, measuredCount: 2 });
        expect(body.open.oldestAgeDays).toBeGreaterThan(2000);
        expect(body.failed).toMatchObject({ count: 1 });
        expect(body.cancelled).toMatchObject({ count: 1, medianAgeDays: 3, oldestAgeDays: 3 });
        expect(item(body, 'CANCELLED')).toMatchObject({ category: 'cancelled', days: 3, cancellationSource: 'inventory' });
        expect(item(body, 'FAILED')).toMatchObject({ category: 'failed', pickupStatus: 'incident' });
        expect(body.value).toBe(5);
    });

    it('a receipt with differences or rejected still counts as the physical receipt', async () => {
        const body = await report();
        expect(item(body, 'B')).toMatchObject({ category: 'received', receivedResult: 'with_differences', receivedStatus: 'applied' });
        expect(item(body, 'C')).toMatchObject({ category: 'received', receivedResult: 'rejected' });
    });

    it('a receipt with no approval is reported apart and does not invent a clock', async () => {
        const body = await report();
        expect(body.receivedWithoutApprovalCount).toBe(1);
        expect(item(body, 'NO-APPROVAL')).toMatchObject({ category: 'receivedWithoutApproval', approvedAt: null, days: null, receivedStatus: 'orphan' });
    });

    it('an RMA without a CRM correlation is measured and counted; one with it is linked to its case', async () => {
        const before = await report();
        expect(before.withoutCrmCorrelationCount).toBe(9);
        expect(item(before, 'A')).toMatchObject({ crmCaseId: null });

        // Odd count now: 2, 3, 4, 6 and 10 days.
        await rma({ name: 'E', approvedAt: day('04', '10'), receivedAt: day('04', '13'), status: 'delivered', crm: true });
        const after = await report();
        expect(after).toMatchObject({ value: 4, n: 5, withoutCrmCorrelationCount: 9 });
        expect(item(after, 'E')).toMatchObject({ category: 'received', days: 3, crmCaseId: `${tag}-CRM-E` });
    });

    it('is N/D with its cause, never 0: empty period, nothing received yet, and receipts with no approval', async () => {
        expect(await report({ from: '2018-01-01', to: '2018-01-31' })).toMatchObject({ value: null, n: 0, unavailableReason: 'empty_cohort' });

        await rma({ name: 'ONLY-OPEN', approvedAt: day('06', '02') });
        const onlyOpen = await report({ from: '2019-06-01', to: '2019-06-30' });
        expect(onlyOpen).toMatchObject({ value: null, unavailableReason: 'no_received_cases', open: { count: 1 } });

        await orphanReceipt('ONLY-NO-APPROVAL', day('07', '02'));
        expect(await report({ from: '2019-07-01', to: '2019-07-31' })).toMatchObject({ value: null, unavailableReason: 'missing_approval', receivedWithoutApprovalCount: 1 });
    });

    it('judges the value against the rule of the last day of the period, and not a filtered cut', async () => {
        const whole = await report();
        expect(whole).toMatchObject({ filtered: false });
        expect(whole.evaluation).toMatchObject({ code: 'rma_receipt_median_days', day: '2019-04-30', value: 4, sample: 5 });
        const cut = await report({ ...APRIL, status: 'incident' });
        expect(cut).toMatchObject({ filtered: true, evaluation: null, ruleVersionId: null, n: 0, failed: { count: 1 } });
        expect(cut.unavailableReason).toBe('no_received_cases');
    });

    it('the category filter and the paging only shape the detail', async () => {
        const all = await report(APRIL);
        const open = await report({ ...APRIL, category: 'open' });
        expect(open.data.map((row: { category: string }) => row.category)).toEqual(['open', 'open']);
        expect([open.value, open.open, open.failed]).toEqual([all.value, all.open, all.failed]);
        const first = await report({ ...APRIL, limit: 3 });
        expect(first.meta).toMatchObject({ page: 1, limit: 3, total: all.meta.total });
        expect(first.data[0].category).toBe('failed');
    });

    it('one clock does not move the other: a new receipt leaves the appointments alone, a new appointment leaves the median alone', async () => {
        const appointments = async () => (await get('coordinator', 'pickup-appointments', { from: '2019-03-01', to: '2019-03-31' })).body;
        const rmaBefore = await report();
        const appointmentsBefore = await appointments();
        expect(appointmentsBefore).toMatchObject({ value: null, n: 0 });

        // A supplier appointment in March 2019, collected on time: it changes KPI 6 and nothing of KPI 7.
        const window = { startsAt: day('03', '10', '16:00:00'), endsAt: day('03', '10', '20:00:00') };
        const [{ dispatch_id: id }] = await db.query(
            `INSERT INTO dispatches (dispatch_type_id, dispatch_status_id, source_order_ref, delivery_address, scheduled_window_start, scheduled_window_end, custody_received_at)
             VALUES ((SELECT dispatch_type_id FROM dispatch_types WHERE name = 'supplier_pickup'), $1, $2, 'Planta e2e', $3, $4, $5) RETURNING dispatch_id`,
            [statusIds['delivered'], `${tag}-APPT`, window.startsAt, window.endsAt, day('03', '10', '18:00:00')]);
        await event(id, 'pickup_scheduled', { pickupWindow: window }, day('03', '01'));
        expect(await appointments()).toMatchObject({ value: 100, n: 1 });
        const rmaAfterAppointment = await report();
        expect([rmaAfterAppointment.value, rmaAfterAppointment.n, rmaAfterAppointment.open, rmaAfterAppointment.meta]).toEqual([rmaBefore.value, rmaBefore.n, rmaBefore.open, rmaBefore.meta]);

        // A late receipt of an RMA approved in March: it changes KPI 7 of March and nothing of KPI 6.
        await rma({ name: 'MARCH', approvedAt: day('03', '02'), receivedAt: day('03', '12'), status: 'delivered' });
        expect(await report({ from: '2019-03-01', to: '2019-03-31' })).toMatchObject({ value: 10, n: 1 });
        const appointmentsAfter = await appointments();
        expect([appointmentsAfter.value, appointmentsAfter.n, appointmentsAfter.counts]).toEqual([100, 1, expect.objectContaining({ onTime: 1 })]);
    });

    it('the coordinator and the supervisor read it; a driver and an anonymous caller do not', async () => {
        expect((await get('supervisor', 'rma-receipts', APRIL)).status).toBe(200);
        expect((await get('coordinator', 'rma-receipts', APRIL)).status).toBe(200);
        const driver = await get('driver', 'rma-receipts', APRIL);
        expect([driver.status, driver.body.error]).toEqual([403, 'INSUFFICIENT_PERMISSIONS']);
        expect((await get(null, 'rma-receipts', APRIL)).status).toBe(401);
    });

    it('rejects invalid parameters with a 400', async () => {
        expect((await get('coordinator', 'rma-receipts', { to: '2019-04-30' })).status).toBe(400);
        const inverted = await get('coordinator', 'rma-receipts', { from: '2019-05-01', to: '2019-04-01' });
        expect([inverted.status, inverted.body.error]).toEqual([400, 'INVALID_DATE_RANGE']);
        const huge = await get('coordinator', 'rma-receipts', { from: '2017-01-01', to: '2019-04-01' });
        expect([huge.status, huge.body.error]).toEqual([400, 'DATE_RANGE_TOO_LARGE']);
        expect((await get('coordinator', 'rma-receipts', { ...APRIL, category: 'nope' })).status).toBe(400);
        expect((await get('coordinator', 'rma-receipts', { ...APRIL, limit: 101 })).status).toBe(400);
    });

    it('returns no personal data in the detail', async () => {
        const body = await report();
        expect(Object.keys(body.data[0]).sort()).toEqual([
            'approvedAt', 'cancellationSource', 'cancelledAt', 'category', 'crmCaseId', 'days', 'pickupDispatchId', 'pickupStatus', 'receiptCorrected',
            'receivedAt', 'receivedResult', 'receivedStatus', 'rmaId',
        ]);
    });
});
