// ST-384.2 — Cobertura de rutas confirmadas a la hora límite, de punta a punta.
//
// AppModule real contra una base real. El corte se toma con el mismo servicio que corre la tarea programada, con un reloj
// fijado en la hora límite del día operativo anterior; las rutas se aprueban por la API. Los días de ruta son fechas
// lejanas propias de la corrida, así el universo de cada corte solo tiene datos de este suite.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module.js';
import { AppConfig } from '../src/config/services/app.config.js';
import { HttpExceptionFilter } from '../src/shared/filters/index.js';
import { hashPassword } from '../src/shared/utils/crypto.util.js';
import { addDays, isOperatingDay, localInstant, nextOperatingDay, previousOperatingDay, type OperatingCalendar } from '../src/app/planning/domain/operating-calendar.js';
import { loadFinalReviewSettings } from '../src/app/final-review/domain/final-review-timeline.js';
import { SettingsService } from '../src/modules/settings/services/settings.service.js';
import { ScheduledTaskRegistry } from '../src/app/scheduler/services/scheduled-task-registry.service.js';
import { CONFIRMATION_SNAPSHOT_TASK } from '../src/app/route-cutoff-coverage/confirmation-snapshot.task.js';
import { ConfirmationSnapshotService } from '../src/app/route-cutoff-coverage/services/confirmation-snapshot.service.js';
import { withEventPurge } from './helpers/purge-append-only-events.js';

interface Case {
    dispatchId: number;
    status: string;
    block: { code: string; detail: string } | null;
    exclusion: { code: string; detail: string } | null;
    routeBatchId: number | null;
    routeVersion: number | null;
}

describe('Route cutoff coverage (e2e, ST-384.2)', () => {
    let app: INestApplication;
    let dataSource: DataSource;
    let apiPrefix: string;
    const run = Date.now().toString(36).toUpperCase();
    const refPrefix = `E2ECOV-${run}-`;
    const userPrefix = 'e2e_cov_';
    const occurrence = (key: string) => `${CONFIRMATION_SNAPSHOT_TASK}@E2E-${run}-${key}`;

    const tokens: Record<string, string> = {};
    const userIds: Record<string, number> = {};
    let warehouse = { id: 0, lat: 0, lon: 0 };
    const statusId: Record<string, number> = {};
    const zoneIds: number[] = [];
    let vehicleId = 0;
    let calendar: OperatingCalendar;
    let windowMinutes = 720;
    let reviewEnd = '';
    let routeCutoff = '';
    let day = '';
    let lateDay = '';
    let emptyDay = '';
    let seq = 0;
    const ids: Record<string, number> = {};
    const batches: Record<string, number> = {};
    let approvedVersion = 0;

    const api = (path: string) => `/${apiPrefix}${path}`;
    const get = (path: string, token = tokens.coordinator) => request(app.getHttpServer()).get(api(path)).set({ Authorization: `Bearer ${token}` });
    const post = (path: string, body: object) => request(app.getHttpServer()).post(api(path)).set({ Authorization: `Bearer ${tokens.coordinator}` }).send(body);
    const report = (query: string, token?: string) => get(`/reports/route-cutoff-coverage?${query}`, token);
    const cases = (query: string, token?: string) => get(`/reports/route-cutoff-coverage/cases?${query}`, token);
    const range = (date: string, zone?: number) => `from=${date}&to=${date}${zone === undefined ? '' : `&zoneId=${zone}`}`;

    /** The clock of the task: the confirmation deadline of the operating day before the route day. */
    const takeCutoff = (routeDay: string, key: string) =>
        app.get(ConfirmationSnapshotService).run({
            trigger: 'schedule', occurrence: occurrence(key), startedAt: localInstant(previousOperatingDay(routeDay, calendar), reviewEnd),
        });

    const makeBatch = async (date: string, status: string, zone: number, resources = false): Promise<number> => {
        const [{ route_batch_id }] = await dataSource.query(
            `INSERT INTO route_batches (status, version, shift_date, delivery_zone_id, origin_warehouse_id, vehicle_id, proposed_driver_id, reviewer_user_id)
             VALUES ($1, 2, $2::date, $3, $4, $5, $6, $7) RETURNING route_batch_id`,
            [status, date, zone, warehouse.id, resources ? vehicleId : null, resources ? userIds.driver : null, userIds.coordinator],
        );
        return route_batch_id as number;
    };

    type PromiseKind = 'firm' | 'open' | 'none';
    const makeDispatch = async (options: {
        date: string; zone: number; batch?: number; promise?: PromiseKind; status?: string; hour?: string; order?: number;
    }): Promise<number> => {
        const promise = options.promise ?? 'firm';
        const deadline = localInstant(previousOperatingDay(options.date, calendar), reviewEnd).getTime();
        const notified = promise === 'none' ? null : new Date(deadline - (promise === 'open' ? 10 : windowMinutes + 120) * 60_000);
        const firmed = promise === 'firm' ? new Date(deadline - 60 * 60_000) : null;
        const hour = options.hour ?? '08:00';
        const [{ dispatch_id }] = await dataSource.query(
            `INSERT INTO dispatches (dispatch_type_id, dispatch_status_id, delivery_zone_id, origin_warehouse_id, source_order_ref,
                                     delivery_address, delivery_latitude, delivery_longitude, estimated_weight_kg,
                                     order_confirmed_at, shipment_ready, route_batch_id, sequence_order,
                                     scheduled_window_start, scheduled_window_end, promise_notified_at, promise_firmed_at, version)
             VALUES ((SELECT dispatch_type_id FROM dispatch_types WHERE name = 'delivery'), $1, $2, $3, $4,
                     'Dirección de prueba', $5, $6, 10, NOW(), TRUE, $7, $8, $9, $10, $11, $12, 1)
             RETURNING dispatch_id`,
            [statusId[options.status ?? (promise === 'none' ? 'in_planning' : 'scheduled')], options.zone, warehouse.id, `${refPrefix}${++seq}`,
             warehouse.lat - seq * 0.001, warehouse.lon, options.batch ?? null, options.order ?? null,
             localInstant(options.date, hour), new Date(localInstant(options.date, hour).getTime() + 20 * 60_000), notified, firmed],
        );
        await dataSource.query(
            `INSERT INTO dispatch_packages (dispatch_id, external_package_id, length_cm, width_cm, height_cm, gross_weight_kg) VALUES ($1, $2, 20, 20, 20, 10)`,
            [dispatch_id, `PKG-${dispatch_id}`],
        );
        return dispatch_id as number;
    };

    const approve = async (batchId: number) => {
        const [batch] = await dataSource.query(`SELECT version FROM route_batches WHERE route_batch_id = $1`, [batchId]);
        const dispatches = await dataSource.query(`SELECT dispatch_id AS "dispatchId", version FROM dispatches WHERE route_batch_id = $1`, [batchId]);
        const response = await post(`/route-batches/${batchId}/approve-final`, { version: batch.version, dispatches });
        expect(response.status, JSON.stringify(response.body)).toBe(200);
        return response.body.version as number;
    };

    const itemsOf = async (cutoffId: number) => await dataSource.query(
        `SELECT dispatch_id, universe_status, route_confirmed_at_cutoff, block_reason_code, route_batch_id
           FROM planning_cutoff_dispatches WHERE planning_cutoff_id = $1 ORDER BY dispatch_id`,
        [cutoffId],
    );

    beforeAll(async () => {
        const moduleRef: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
        app = moduleRef.createNestApplication();
        apiPrefix = app.get(AppConfig).apiPrefix;
        app.setGlobalPrefix(apiPrefix);
        app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true, transformOptions: { enableImplicitConversion: false } }));
        app.useGlobalFilters(new HttpExceptionFilter());
        await app.init();
        dataSource = moduleRef.get(DataSource);

        const roles: Record<string, number> = {};
        for (const r of await dataSource.query(`SELECT role_id AS id, name FROM roles`)) roles[r.name] = r.id;
        for (const s of await dataSource.query(`SELECT dispatch_status_id AS id, name FROM dispatch_statuses`)) statusId[s.name] = s.id;
        const passwordHash = await hashPassword('E2eTest1234');
        for (const role of ['coordinator', 'supervisor', 'driver']) {
            const username = `${userPrefix}${role}_${run}`;
            const [{ user_id }] = await dataSource.query(
                `INSERT INTO users (role_id, full_name, username, password_hash, requires_pwd_change, active) VALUES ($1, $2, $3, $4, false, true) RETURNING user_id`,
                [roles[role], `Cov ${role} ${run}`, username, passwordHash],
            );
            userIds[role] = user_id;
            tokens[role] = (await request(app.getHttpServer()).post(api('/auth/login')).send({ username, password: 'E2eTest1234' })).body.accessToken;
        }

        const [wh] = await dataSource.query(`SELECT warehouse_id, latitude, longitude FROM warehouses WHERE active = TRUE ORDER BY warehouse_id LIMIT 1`);
        warehouse = { id: wh.warehouse_id, lat: Number(wh.latitude), lon: Number(wh.longitude) };
        const settings = app.get(SettingsService);
        reviewEnd = await settings.getString('final_review_end_time', '');
        routeCutoff = await settings.getString('route_cutoff_time', '');
        const loaded = await loadFinalReviewSettings(settings);
        expect(loaded.ok, JSON.stringify(loaded)).toBe(true);
        calendar = loaded.values!.calendar;
        windowMinutes = await settings.getNumber('promise_response_window_minutes', 720);

        const offset = (Date.now() % 2500) * 7;
        day = nextOperatingDay(addDays('2060-01-01', offset), calendar);
        emptyDay = nextOperatingDay(day, calendar);
        lateDay = nextOperatingDay(addDays('1950-01-01', offset), calendar);

        for (const key of ['A', 'B']) {
            const [{ delivery_zone_id }] = await dataSource.query(
                `INSERT INTO delivery_zones (code, name, estimated_time_min) VALUES ($1, $2, 30) RETURNING delivery_zone_id`,
                [`CV${key}${run}`.slice(0, 20), `Zona e2e cobertura ${key} ${run}`],
            );
            zoneIds.push(delivery_zone_id);
        }
        const [zoneA, zoneB] = zoneIds;
        const [{ vehicle_status_id }] = await dataSource.query(`SELECT vehicle_status_id FROM vehicle_statuses WHERE name = 'active'`);
        const [{ vehicle_id }] = await dataSource.query(
            `INSERT INTO vehicles (vehicle_status_id, type, model, plate, capacity_kg, capacity_m3) VALUES ($1, 'camioneta', 'E2E cobertura', $2, 1000, 50) RETURNING vehicle_id`,
            [vehicle_status_id, `C${run}`.slice(0, 15)],
        );
        vehicleId = vehicle_id;

        // The route day: one approved route and every way of not having one.
        batches.approved = await makeBatch(day, 'pending_final_review', zoneA, true);
        ids.coveredA = await makeDispatch({ date: day, zone: zoneA, batch: batches.approved, order: 1, hour: '08:00' });
        ids.coveredB = await makeDispatch({ date: day, zone: zoneA, batch: batches.approved, order: 2, hour: '15:00' });
        batches.pending = await makeBatch(day, 'pending_final_review', zoneA);
        ids.pending = await makeDispatch({ date: day, zone: zoneA, batch: batches.pending, hour: '09:00' });
        batches.failed = await makeBatch(day, 'provisional', zoneA);
        ids.failed = await makeDispatch({ date: day, zone: zoneA, batch: batches.failed, hour: '08:00' });
        await dataSource.query(
            `INSERT INTO route_batch_events (route_batch_id, event_type, actor_type, reason) VALUES ($1, 'cutoff_failed', 'system', 'capacity_exceeded')`,
            [batches.failed],
        );
        batches.mixed = await makeBatch(day, 'provisional', zoneB);
        ids.provisional = await makeDispatch({ date: day, zone: zoneB, batch: batches.mixed, hour: '14:00' });
        ids.open = await makeDispatch({ date: day, zone: zoneB, batch: batches.mixed, promise: 'open' });
        ids.noPromise = await makeDispatch({ date: day, zone: zoneB, batch: batches.mixed, promise: 'none' });
        ids.cancelled = await makeDispatch({ date: day, zone: zoneB, batch: batches.mixed, status: 'cancelled' });
        ids.loose = await makeDispatch({ date: day, zone: zoneA, hour: '08:00' });
        // 23:30 in Bolivia is already the next day in UTC: it still belongs to the route day.
        ids.lateNight = await makeDispatch({ date: day, zone: zoneB, hour: '23:30' });
        ids.otherDay = await makeDispatch({ date: nextOperatingDay(emptyDay, calendar), zone: zoneA });

        approvedVersion = await approve(batches.approved);

        // A past route day whose route is approved today, long after its deadline.
        batches.late = await makeBatch(lateDay, 'pending_final_review', zoneA, true);
        ids.late = await makeDispatch({ date: lateDay, zone: zoneA, batch: batches.late, order: 1 });
        await approve(batches.late);
    });

    afterAll(async () => {
        const batchIds: number[] = zoneIds.length
            ? (await dataSource.query(`SELECT route_batch_id AS id FROM route_batches WHERE delivery_zone_id = ANY($1::int[])`, [zoneIds])).map((r: { id: number }) => r.id)
            : [];
        await withEventPurge(dataSource, { dispatchRefs: [`${refPrefix}%`], routeBatchIds: batchIds, userNames: [`${userPrefix}%_${run}`] }, async (manager) => {
            // A cutoff of a day with no dispatch has no row that ties it to the suite.
            await manager.query(`DELETE FROM planning_cutoffs WHERE occurrence LIKE $1`, [`${occurrence('')}%`]);
        });
        await dataSource.query(`DELETE FROM dispatches WHERE source_order_ref LIKE $1`, [`${refPrefix}%`]);
        if (batchIds.length) await dataSource.query(`DELETE FROM route_batches WHERE route_batch_id = ANY($1::int[])`, [batchIds]);
        if (vehicleId) await dataSource.query(`DELETE FROM vehicles WHERE vehicle_id = $1`, [vehicleId]);
        if (zoneIds.length) await dataSource.query(`DELETE FROM delivery_zones WHERE delivery_zone_id = ANY($1::int[])`, [zoneIds]);
        await dataSource.query(`DELETE FROM users WHERE username LIKE $1`, [`${userPrefix}%_${run}`]);
        await app?.close();
    });

    describe('the cutoff of the confirmation deadline', () => {
        let cutoffId = 0;

        it('is a scheduled task at the confirmation deadline', () => {
            expect(app.get(ScheduledTaskRegistry).get(CONFIRMATION_SNAPSHOT_TASK)?.schedule).toEqual({ kind: 'time', settingKey: 'final_review_end_time' });
        });

        it('freezes the dispatches of the route day, with or without a batch, and which ones had a confirmed route', async () => {
            const summary = await takeCutoff(day, 'DAY');
            expect(summary).toMatchObject({ status: 'executed', shiftDate: day, eligible: 7, covered: 2, excluded: 2 });
            cutoffId = summary.planningCutoffId!;

            const items = await itemsOf(cutoffId);
            const byId = new Map<number, (typeof items)[number]>(items.map((item: { dispatch_id: number }) => [item.dispatch_id, item]));
            expect(items).toHaveLength(9);
            expect(byId.has(ids.cancelled)).toBe(false);
            expect(byId.has(ids.otherDay)).toBe(false);
            expect(byId.get(ids.coveredA)).toMatchObject({ universe_status: 'eligible', route_confirmed_at_cutoff: true, route_batch_id: batches.approved });
            expect(byId.get(ids.loose)).toMatchObject({ block_reason_code: 'without_batch', route_batch_id: null });
            expect(byId.get(ids.lateNight)).toMatchObject({ universe_status: 'eligible', block_reason_code: 'without_batch' });
            expect(byId.get(ids.open)).toMatchObject({ universe_status: 'excluded', block_reason_code: null });

            const [header] = await dataSource.query(
                `SELECT cutoff_kind, trigger_type, cutoff_at, eligibility_rule_version, eligibility_window_minutes, snapshot_at >= cutoff_at AS ordered
                   FROM planning_cutoffs WHERE planning_cutoff_id = $1`, [cutoffId]);
            expect(header).toMatchObject({ cutoff_kind: 'confirmation_deadline', trigger_type: 'scheduled', eligibility_rule_version: 1, eligibility_window_minutes: windowMinutes, ordered: true });
            expect(header.cutoff_at.toISOString()).toBe(localInstant(previousOperatingDay(day, calendar), reviewEnd).toISOString());
        });

        it('keeps the first cutoff of the day when it runs again', async () => {
            const before = await itemsOf(cutoffId);
            for (const key of ['DAY', 'DAY-AGAIN']) expect((await takeCutoff(day, key)).status).toBe('already_taken');
            expect(await itemsOf(cutoffId)).toEqual(before);
        });

        it('does nothing on a day that is not the one before a route day, or when it is run by hand', async () => {
            let holiday = addDays(day, -1);
            while (isOperatingDay(holiday, calendar)) holiday = addDays(holiday, -1);
            const idle = await app.get(ConfirmationSnapshotService).run({ trigger: 'schedule', occurrence: occurrence('REST'), startedAt: localInstant(holiday, reviewEnd) });
            expect(idle.status).toBe('not_review_day');
            const manual = await app.get(ConfirmationSnapshotService).run({ trigger: 'manual', occurrence: null, startedAt: new Date() });
            expect(manual).toMatchObject({ status: 'blocked', planningCutoffId: null });
        });

        it('does not count a route approved after the deadline', async () => {
            const summary = await takeCutoff(lateDay, 'LATE');
            expect(summary).toMatchObject({ status: 'executed', eligible: 1, covered: 0 });
            const response = await cases(range(lateDay));
            expect(response.body.data).toHaveLength(1);
            expect(response.body.data[0]).toMatchObject({ dispatchId: ids.late, block: { code: 'route_pending_review', detail: 'Its batch was approved after the cutoff.' } });
        });

        it('is not mixed with the readings of the planning runs', async () => {
            expect((await get(`/planning/cutoffs?date=${day}`)).body.data).toEqual([]);
            expect((await get(`/planning/cutoffs/coverage?cutoffId=${cutoffId}`)).body).toMatchObject({ available: false, reason: 'NO_SNAPSHOT' });
        });
    });

    describe('the report', () => {
        const numbers = { eligible: 7, covered: 2, unrouted: 5, excluded: 2, value: 28.57, nd: null };

        it('gives covered over eligible, the sample, the rules that ran and the status of the indicator', async () => {
            const response = await report(range(day));
            expect(response.status, JSON.stringify(response.body)).toBe(200);
            expect(response.body).toMatchObject({ ...numbers, daysWithSnapshot: 1, daysWithoutSnapshot: 0 });
            expect(response.body.evaluation).toMatchObject({ code: 'route_cutoff_coverage', sample: 7, value: 28.57 });
            expect(response.body.trend).toHaveLength(1);
            expect(response.body.trend[0]).toMatchObject({ date: day, ...numbers, cutoff: { reviewEndTime: reviewEnd, routeCutoffTime: routeCutoff, eligibilityRuleVersion: 1 } });
        });

        it('filters by zone and by shift as they were at the cutoff', async () => {
            const [zoneA, zoneB] = zoneIds;
            expect((await report(range(day, zoneA))).body).toMatchObject({ eligible: 5, covered: 2, excluded: 0, value: 40 });
            expect((await report(range(day, zoneB))).body).toMatchObject({ eligible: 2, covered: 0, excluded: 2, value: 0 });
            expect((await report(`${range(day)}&shift=morning`)).body).toMatchObject({ eligible: 4, covered: 1 });
            expect((await report(`${range(day)}&shift=afternoon`)).body).toMatchObject({ eligible: 3, covered: 1 });
        });

        it('orders the queue by window and then by block, and the pages add up to the totals', async () => {
            const queue: Case[] = [];
            for (let page = 1; page <= 3; page++) {
                const response = await cases(`${range(day)}&limit=2&page=${page}`);
                expect(response.body.meta).toEqual({ page, limit: 2, total: 5, pages: 3 });
                queue.push(...response.body.data);
            }
            expect(queue.map((row) => [row.dispatchId, row.block?.code])).toEqual([
                [ids.loose, 'without_batch'],
                [ids.failed, 'route_validation_failed'],
                [ids.pending, 'route_pending_review'],
                [ids.provisional, 'route_provisional'],
                [ids.lateNight, 'without_batch'],
            ]);
            expect(queue[1].block!.detail).toContain('capacity_exceeded');
            expect((await cases(`${range(day)}&status=covered`)).body.data.map((row: Case) => [row.dispatchId, row.routeVersion]))
                .toEqual([[ids.coveredA, approvedVersion], [ids.coveredB, approvedVersion]]);
            const excluded = (await cases(`${range(day)}&status=excluded`)).body.data as Case[];
            expect(excluded.map((row) => row.exclusion!.code).sort()).toEqual(['cutoff_no_promise', 'cutoff_window_open']);
        });

        it('does not change when the routes advance after the cutoff', async () => {
            await dataSource.query(`UPDATE dispatches SET dispatch_status_id = $2, route_batch_id = NULL, sequence_order = NULL WHERE dispatch_id = $1`, [ids.coveredA, statusId.cancelled]);
            await dataSource.query(`UPDATE route_batches SET status = 'confirmed' WHERE route_batch_id = $1`, [batches.pending]);
            await dataSource.query(`UPDATE dispatches SET delivery_zone_id = $2, scheduled_window_start = scheduled_window_start + interval '7 hours', scheduled_window_end = scheduled_window_end + interval '7 hours' WHERE dispatch_id = $1`, [ids.loose, zoneIds[1]]);

            expect((await report(range(day))).body).toMatchObject(numbers);
            expect((await report(range(day, zoneIds[0]))).body).toMatchObject({ eligible: 5, covered: 2 });
            expect((await cases(range(day))).body.data.map((row: Case) => row.dispatchId))
                .toEqual([ids.loose, ids.failed, ids.pending, ids.provisional, ids.lateNight]);
        });

        it('adds the days that have a cutoff and never averages them', async () => {
            expect((await takeCutoff(emptyDay, 'EMPTY')).status).toBe('executed');
            const response = await report(`from=${day}&to=${emptyDay}`);
            expect(response.body).toMatchObject({ eligible: 7, covered: 2, value: 28.57, daysWithSnapshot: 2 });
            expect(response.body.trend.at(-1)).toMatchObject({ date: emptyDay, eligible: 0, value: null, nd: 'no_eligible_dispatches' });
        });

        it('is N/D for the days without a cutoff, which are listed and never rebuilt', async () => {
            const response = await report('from=1901-03-04&to=1901-03-10');
            expect(response.body).toMatchObject({ eligible: 0, value: null, nd: 'no_snapshot', daysWithSnapshot: 0 });
            expect(response.body.daysWithoutSnapshot).toBeGreaterThan(0);
            expect(response.body.trend).toHaveLength(response.body.daysWithoutSnapshot);
            for (const point of response.body.trend) expect(point).toMatchObject({ cutoff: null, value: null, nd: 'no_snapshot' });
            expect(response.body.evaluation.value).toBeNull();
            expect((await cases('from=1901-03-04&to=1901-03-10')).body).toMatchObject({ data: [], meta: { total: 0, pages: 0 } });
        });
    });

    describe('access and validation', () => {
        it('lets the coordinator and the supervisor read, and nobody else', async () => {
            for (const read of [report, cases]) {
                expect((await read(range(day), tokens.supervisor)).status).toBe(200);
                expect((await read(range(day), tokens.driver)).status).toBe(403);
                expect((await read(range(day), 'not-a-token')).status).toBe(401);
            }
        });

        it('answers 400 to a wrong range or filter', async () => {
            expect((await report('from=2026-01-02&to=2026-01-01')).body).toMatchObject({ statusCode: 400, error: 'INVALID_REPORT_DATE_RANGE' });
            expect((await cases('from=2025-01-01&to=2026-06-01')).body.error).toBe('INVALID_REPORT_DATE_RANGE');
            for (const query of ['to=2026-01-01', 'from=2026-02-30&to=2026-03-01', `${range(day)}&shift=night`, `${range(day)}&zoneId=0`, `${range(day)}&other=1`]) {
                expect((await report(query)).status, query).toBe(400);
            }
            for (const query of [`${range(day)}&limit=101`, `${range(day)}&status=all`, `${range(day)}&page=0`]) expect((await cases(query)).status, query).toBe(400);
        });
    });
});
