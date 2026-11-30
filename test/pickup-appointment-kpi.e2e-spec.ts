// ST-387.2 (ES-387, KPI 6) — HTTP/PostgreSQL acceptance checks for GET /reports/pickup-appointments.
//
// The facts are the ones the backend really leaves (`dispatches` and the `dispatch_events` the views of ST-387.1 read), with the
// moments of the past set by hand so every deadline is exact. Everything carries a per-run prefix and is deleted afterwards.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module.js';
import { AppConfig } from '../src/config/services/app.config.js';
import { HttpExceptionFilter } from '../src/shared/filters/index.js';
import { hashPassword } from '../src/shared/utils/crypto.util.js';
import { todayInOperatingTimeZone } from '../src/modules/dispatch/dispatches/utils/operating-date.util.js';
import { withEventPurge } from './helpers/purge-append-only-events.js';

type Actor = 'coordinator' | 'supervisor' | 'driver';
type Query = Record<string, string | number | undefined>;

// February 2019: the past (every deadline has expired) and a month no other suite writes in. Bolivia is UTC-4.
const END = (day: string) => `2019-02-${day}T20:00:00.000Z`;
const FEB = { from: '2019-02-01', to: '2019-02-28' };

describe('GET /reports/pickup-appointments (e2e, ST-387.2)', () => {
    let app: INestApplication;
    let db: DataSource;
    let apiPrefix: string;
    const tokens: Record<Actor, string> = { coordinator: '', supervisor: '', driver: '' };
    const run = Date.now().toString(36).toUpperCase();
    const tag = `PA${run}`;
    const supplier = `SUP-${run}`;
    const ids: Record<string, number> = {};
    let pickupTypeId = 0;
    let warehouseId = 0;
    const statusIds: Record<string, number> = {};

    const get = (actor: Actor | null, query: Query) => {
        const req = request(app.getHttpServer()).get(`/${apiPrefix}/reports/pickup-appointments`).query(query);
        return actor ? req.set('Authorization', `Bearer ${tokens[actor]}`) : req;
    };
    const report = async (query: Query = FEB) => {
        const res = await get('coordinator', query);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        return res.body;
    };

    interface Appointment {
        name: string;
        status: string;
        windowEnd: string;
        pickedUpAt?: string;
        /** Moment the appointment was agreed; defaults to 10 days before the end of the window. */
        agreedAt?: string;
    }

    const event = async (dispatchId: number, type: string, metadata: object, createdAt: string) =>
        await db.query(`INSERT INTO dispatch_events (dispatch_id, event_type, metadata, created_at) VALUES ($1, $2, $3::jsonb, $4)`, [dispatchId, type, JSON.stringify(metadata), createdAt]);

    const windowOf = (end: string) => ({ startsAt: new Date(Date.parse(end) - 2 * 3_600_000).toISOString(), endsAt: end });

    const appointment = async (a: Appointment): Promise<number> => {
        const window = windowOf(a.windowEnd);
        const [{ dispatch_id: id }] = await db.query(
            `INSERT INTO dispatches (dispatch_type_id, dispatch_status_id, destination_warehouse_id, source_order_ref, delivery_address,
                                     scheduled_window_start, scheduled_window_end, custody_received_at)
             VALUES ($1, $2, $3, $4, 'Planta e2e ST-387.2', $5, $6, $7) RETURNING dispatch_id`,
            [pickupTypeId, statusIds[a.status], warehouseId, `${tag}-${a.name}`, window.startsAt, window.endsAt, a.pickedUpAt ?? null],
        );
        ids[a.name] = id;
        await event(id, 'created', { source: 'procurement', supplier: { supplierId: supplier, name: `Proveedor ${tag}` } }, '2019-01-01T00:00:00.000Z');
        await event(id, 'pickup_scheduled', { pickupWindow: window }, a.agreedAt ?? new Date(Date.parse(a.windowEnd) - 10 * 86_400_000).toISOString());
        return id;
    };

    const item = (body: { data: any[] }, name: string) => body.data.find((row) => row.dispatchId === ids[name]);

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
            const username = `e2e_pa_${actor}_${run}`;
            await db.query(`INSERT INTO users (role_id, full_name, username, password_hash, requires_pwd_change) VALUES ($1, $2, $3, $4, false)`, [roleId, `ST-387.2 ${actor} ${run}`, username, passwordHash]);
            const login = await request(app.getHttpServer()).post(`/${apiPrefix}/auth/login`).send({ username, password: 'E2eTest1234' });
            expect(login.status, `login ${actor}`).toBe(200);
            tokens[actor] = login.body.accessToken as string;
        }
        for (const row of await db.query(`SELECT dispatch_status_id, name FROM dispatch_statuses`)) statusIds[row.name] = row.dispatch_status_id;
        [{ dispatch_type_id: pickupTypeId }] = await db.query(`SELECT dispatch_type_id FROM dispatch_types WHERE name = 'supplier_pickup'`);
        [{ warehouse_id: warehouseId }] = await db.query(
            `INSERT INTO warehouses (code, name, address, latitude, longitude, reception_start_time, reception_end_time)
             VALUES ($1, $2, 'Dirección E2E', -16.5, -68.15, '08:00', '18:00') RETURNING warehouse_id`, [`W387${run}`, `E2E387 ${run}`]);

        // ── February 2019 (see the expected figures in the tests) ──
        await appointment({ name: 'on-time', status: 'delivered', windowEnd: END('10'), pickedUpAt: '2019-02-10T19:00:00.000Z' });
        await appointment({ name: 'boundary', status: 'delivered', windowEnd: END('10'), pickedUpAt: END('10') });
        await appointment({ name: 'one-ms-late', status: 'delivered', windowEnd: END('10'), pickedUpAt: '2019-02-10T20:00:00.001Z' });
        await appointment({ name: 'failed', status: 'incident', windowEnd: END('11') });
        await appointment({ name: 'pending', status: 'assigned', windowEnd: END('11') });
        await appointment({ name: 'unknown-timing', status: 'delivered', windowEnd: END('11') });

        const before = await appointment({ name: 'cancelled-before', status: 'cancelled', windowEnd: END('12') });
        await event(before, 'status_changed', { status: 'cancelled', cancelledAt: '2019-02-12T10:00:00.000Z' }, '2019-02-12T10:00:00.000Z');
        const after = await appointment({ name: 'cancelled-after', status: 'cancelled', windowEnd: END('12') });
        await event(after, 'status_changed', { status: 'cancelled', cancelledAt: '2019-02-12T21:00:00.000Z' }, '2019-02-12T21:00:00.000Z');

        // Rescheduled AFTER the deadline: the expired window stays measured, so collecting inside the new one does not save it.
        const late = await appointment({ name: 'moved-after-expiry', status: 'delivered', windowEnd: END('13'), pickedUpAt: '2019-02-14T19:00:00.000Z' });
        await event(late, 'pickup_rescheduled', { pickupWindow: windowOf(END('14')), previousWindow: windowOf(END('13')) }, '2019-02-13T22:00:00.000Z');
        // Rescheduled BEFORE the deadline: the new window is the one measured.
        const early = await appointment({ name: 'moved-before-expiry', status: 'delivered', windowEnd: END('13'), pickedUpAt: '2019-02-14T19:00:00.000Z' });
        await event(early, 'pickup_rescheduled', { pickupWindow: windowOf(END('14')), previousWindow: windowOf(END('13')) }, '2019-02-13T10:00:00.000Z');
    });

    afterAll(async () => {
        if (db?.isInitialized) {
            await withEventPurge(db, { dispatchRefs: [`${tag}%`], userNames: [`e2e_pa_%_${run}`] }, async (manager) => {
                await manager.query(`DELETE FROM dispatches WHERE source_order_ref LIKE $1`, [`${tag}%`]);
                await manager.query(`DELETE FROM warehouses WHERE warehouse_id = $1`, [warehouseId]);
                await manager.query(`DELETE FROM users WHERE username LIKE $1`, [`e2e_pa_%_${run}`]);
            });
        }
        await app?.close();
    });

    it('classifies every appointment in exactly one category and computes the rate from them', async () => {
        const body = await report({ ...FEB, supplierId: supplier });
        expect(body.counts).toEqual({
            onTime: 3, late: 2, failed: 1, pendingOverdue: 1, cancelledAfterExpiry: 1, notDue: 0, cancelledBeforeExpiry: 1, unknownTiming: 1,
        });
        expect(body).toMatchObject({ kpiCode: 'pickup_appointment_compliance', dateBasis: 'window_end', numerator: 3, denominator: 8, n: 8, value: 37.5, unavailableReason: null });
    });

    it('the deadline is inclusive: collecting exactly at the end is on time, one millisecond later is late', async () => {
        const body = await report({ ...FEB, supplierId: supplier, limit: 100 });
        expect(item(body, 'boundary')).toMatchObject({ category: 'onTime', delayMinutes: null });
        expect(item(body, 'one-ms-late')).toMatchObject({ category: 'late' });
        expect(item(body, 'on-time')).toMatchObject({ category: 'onTime' });
    });

    it('an expired pending pickup and a failed one are breaches, listed with how long they are overdue', async () => {
        const body = await report({ ...FEB, supplierId: supplier, limit: 100 });
        expect(item(body, 'pending')).toMatchObject({ category: 'pendingOverdue' });
        expect(item(body, 'failed')).toMatchObject({ category: 'failed' });
        expect(item(body, 'pending').delayMinutes).toBeGreaterThan(60 * 24 * 365);
    });

    it('a cancellation up to the deadline excludes the appointment; a later one keeps the breach', async () => {
        const body = await report({ ...FEB, supplierId: supplier, limit: 100 });
        expect(item(body, 'cancelled-before')).toMatchObject({ category: 'cancelledBeforeExpiry', cancelledAt: '2019-02-12T10:00:00.000Z' });
        expect(item(body, 'cancelled-after')).toMatchObject({ category: 'cancelledAfterExpiry', cancelledAt: '2019-02-12T21:00:00.000Z' });
    });

    it('a change of appointment after the deadline does not hide the miss; one before it replaces the window', async () => {
        const body = await report({ ...FEB, supplierId: supplier, limit: 100 });
        expect(item(body, 'moved-after-expiry')).toMatchObject({ category: 'late', replacedAfterExpiry: true, appointmentCount: 2, windowEnd: END('13') });
        expect(item(body, 'moved-before-expiry')).toMatchObject({ category: 'onTime', replacedAfterExpiry: false, appointmentCount: 2, windowEnd: END('14') });
    });

    it('a collected pickup with no custody moment is N/D apart, never guessed', async () => {
        const body = await report({ ...FEB, supplierId: supplier, limit: 100 });
        expect(item(body, 'unknown-timing')).toMatchObject({ category: 'unknownTiming', pickedUpAt: null });
    });

    it('a future appointment is outside the cohort: its own count, and N/D (never 0) when nothing else is eligible', async () => {
        const today = todayInOperatingTimeZone();
        const tomorrow = new Date(Date.parse(`${today}T00:00:00Z`) + 2 * 86_400_000).toISOString().slice(0, 10);
        await appointment({ name: 'future', status: 'assigned', windowEnd: `${tomorrow}T20:00:00.000Z`, agreedAt: new Date().toISOString() });
        const body = await report({ from: today, to: tomorrow, supplierId: supplier });
        expect(body.counts).toMatchObject({ notDue: 1, pendingOverdue: 0 });
        expect(body).toMatchObject({ value: null, denominator: 0, unavailableReason: 'empty_cohort' });
    });

    it('an empty period is N/D with its cause', async () => {
        expect(await report({ from: '2018-01-01', to: '2018-01-31' })).toMatchObject({ value: null, n: 0, unavailableReason: 'empty_cohort' });
    });

    it('filters narrow the cohort and are not judged against the rule; the unfiltered figure is', async () => {
        const filtered = await report({ ...FEB, warehouseId });
        expect(filtered).toMatchObject({ filtered: true, evaluation: null, ruleVersionId: null });
        expect(filtered.denominator).toBe(8);
        const whole = await report(FEB);
        expect(whole).toMatchObject({ filtered: false });
        expect(whole).toHaveProperty('ruleVersionId');
        expect(whole.evaluation).toMatchObject({ code: 'pickup_appointment_compliance', day: '2019-02-28' });
        const other = await report({ ...FEB, supplierId: `${supplier}-OTHER` });
        expect(other).toMatchObject({ denominator: 0, value: null });
    });

    it('the category filter and the paging only shape the detail, never the rate or the counts', async () => {
        const all = await report({ ...FEB, supplierId: supplier });
        const late = await report({ ...FEB, supplierId: supplier, category: 'late' });
        expect(late.data.map((row: { category: string }) => row.category)).toEqual(['late', 'late']);
        expect(late.meta).toMatchObject({ total: 2, pages: 1 });
        expect([late.value, late.counts]).toEqual([all.value, all.counts]);

        const first = await report({ ...FEB, supplierId: supplier, limit: 4 });
        const second = await report({ ...FEB, supplierId: supplier, limit: 4, page: 2 });
        expect(first.meta).toMatchObject({ page: 1, limit: 4, total: 10, pages: 3 });
        expect(first.data[0].category).toBe('failed');
        expect(new Set([...first.data, ...second.data].map((row: { dispatchId: number }) => row.dispatchId)).size).toBe(8);
    });

    it('the coordinator and the supervisor read it; a driver and an anonymous caller do not', async () => {
        expect((await get('supervisor', FEB)).status).toBe(200);
        expect((await get('coordinator', FEB)).status).toBe(200);
        const driver = await get('driver', FEB);
        expect(driver.status).toBe(403);
        expect(driver.body.error).toBe('INSUFFICIENT_PERMISSIONS');
        expect((await get(null, FEB)).status).toBe(401);
    });

    it('rejects invalid parameters with a 400', async () => {
        expect((await get('coordinator', { to: '2019-02-28' })).status).toBe(400);
        const inverted = await get('coordinator', { from: '2019-03-01', to: '2019-02-01' });
        expect([inverted.status, inverted.body.error]).toEqual([400, 'INVALID_DATE_RANGE']);
        const huge = await get('coordinator', { from: '2017-01-01', to: '2019-02-01' });
        expect([huge.status, huge.body.error]).toEqual([400, 'DATE_RANGE_TOO_LARGE']);
        expect((await get('coordinator', { ...FEB, category: 'nope' })).status).toBe(400);
        expect((await get('coordinator', { ...FEB, limit: 101 })).status).toBe(400);
        expect((await get('coordinator', { ...FEB, status: 'nope' })).status).toBe(400);
    });

    it('returns no personal data and no evidence in the detail', async () => {
        const body = await report({ ...FEB, supplierId: supplier });
        expect(Object.keys(body.data[0]).sort()).toEqual([
            'appointmentCount', 'cancelledAt', 'category', 'delayMinutes', 'dispatchId', 'hasReconstructedVersions', 'pickedUpAt', 'purchaseOrderRef',
            'replacedAfterExpiry', 'status', 'supplierId', 'supplierName', 'windowEnd', 'windowSource', 'windowStart',
        ]);
    });
});
