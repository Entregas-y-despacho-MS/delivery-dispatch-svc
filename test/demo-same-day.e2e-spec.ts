// DEMO ONLY (branch demo/mismo-dia, never merged) — the whole same-day chain with DEMO_SAME_DAY=true:
// order intake (the real dispatch generator, as the ERP message leaves it) → POST /planning/generate →
// 1st approval → POST /planning/cutoff → 2nd approval → GET /dispatches/my-assignments of today.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => { process.env.DEMO_SAME_DAY = 'true'; });

import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module.js';
import { AppConfig } from '../src/config/services/app.config.js';
import { HttpExceptionFilter } from '../src/shared/filters/index.js';
import { hashPassword } from '../src/shared/utils/crypto.util.js';
import { OsrmPort } from '../src/plugins/osrm/osrm.port.js';
import { PlanCandidatesRepository } from '../src/app/planning/services/plan-candidates.repository.js';
import { FakeOsrm } from '../src/app/planning/domain/plan-fixtures.helper-spec.js';
import { localDate } from '../src/app/planning/domain/operating-calendar.js';
import { DispatchGenerator } from '../src/modules/messaging/sales-order-intake/ports/dispatch-generator.port.js';
import type { ConsolidatedOrder } from '../src/modules/messaging/sales-order-intake/domain/consolidated-order.types.js';
import { withEventPurge } from './helpers/purge-append-only-events.js';

describe('DEMO_SAME_DAY: plan and run a route the same day (e2e)', () => {
    let app: INestApplication;
    let dataSource: DataSource;
    let apiPrefix: string;
    const run = Date.now().toString(36).toUpperCase();
    const refPrefix = `E2EDEMO-${run}-`;
    const userPrefix = 'e2e_demo_';
    const today = localDate(new Date());
    const scope = { vehicleIds: new Set<number>(), zoneIds: [] as number[] };
    const originalSettings: Record<string, string> = {};
    let coordinatorToken = '';
    let driverToken = '';
    const driverIds: number[] = [];

    class ScopedCandidates extends PlanCandidatesRepository {
        async findVehicles() {
            return (await super.findVehicles()).filter((v) => scope.vehicleIds.has(v.vehicleId));
        }
    }

    const api = (path: string) => `/${apiPrefix}${path}`;
    const coord = () => ({ Authorization: `Bearer ${coordinatorToken}` });
    const putSetting = async (key: string, value: string) => {
        const [row] = await dataSource.query(`SELECT setting_value AS value FROM settings WHERE setting_key = $1`, [key]);
        if (!(key in originalSettings)) originalSettings[key] = row?.value ?? '';
        const res = await request(app.getHttpServer()).put(api(`/settings/${key}`)).set(coord()).send({ value });
        expect(res.status, `${key}: ${JSON.stringify(res.body)}`).toBe(200);
    };

    beforeAll(async () => {
        const moduleRef: TestingModule = await Test.createTestingModule({ imports: [AppModule] })
            .overrideProvider(OsrmPort).useValue(new FakeOsrm())
            .overrideProvider(PlanCandidatesRepository)
            .useFactory({ factory: (ds: DataSource) => new ScopedCandidates(ds), inject: [DataSource] })
            .compile();
        app = moduleRef.createNestApplication();
        apiPrefix = app.get(AppConfig).apiPrefix;
        app.setGlobalPrefix(apiPrefix);
        app.useGlobalPipes(new ValidationPipe({
            transform: true, whitelist: true, forbidNonWhitelisted: true,
            transformOptions: { enableImplicitConversion: false },
        }));
        app.useGlobalFilters(new HttpExceptionFilter());
        await app.init();
        dataSource = moduleRef.get(DataSource);
        expect(app.get(AppConfig).demoSameDay).toBe(true);

        const roles: Record<string, number> = {};
        for (const r of await dataSource.query(`SELECT role_id AS id, name FROM roles`)) roles[r.name] = r.id;
        const passwordHash = await hashPassword('E2eTest1234');
        const makeUser = async (key: string, role: string) => {
            const [{ user_id }] = await dataSource.query(
                `INSERT INTO users (role_id, full_name, username, password_hash, requires_pwd_change, active)
                 VALUES ($1, $2, $3, $4, false, true) RETURNING user_id`,
                [roles[role], `Demo ${key} ${run}`, `${userPrefix}${key}_${run}`, passwordHash],
            );
            return user_id as number;
        };
        await makeUser('coordinator', 'coordinator');
        for (let i = 0; i < 3; i++) driverIds.push(await makeUser(`driver${i}`, 'driver'));
        const login = async (key: string) => (await request(app.getHttpServer()).post(api('/auth/login'))
            .send({ username: `${userPrefix}${key}_${run}`, password: 'E2eTest1234' })).body.accessToken as string;
        coordinatorToken = await login('coordinator');

        const [{ vehicle_status_id }] = await dataSource.query(`SELECT vehicle_status_id FROM vehicle_statuses WHERE name = 'active'`);
        const [{ vehicle_id }] = await dataSource.query(
            `INSERT INTO vehicles (vehicle_status_id, type, model, plate, capacity_kg, capacity_m3)
             VALUES ($1, 'camioneta', 'E2E demo', $2, 1000, 50) RETURNING vehicle_id`,
            [vehicle_status_id, `D${run}`.slice(0, 15)],
        );
        scope.vehicleIds.add(vehicle_id);

        // A zone that covers the points of the orders (the seed has none that is guaranteed to).
        const [{ delivery_zone_id }] = await dataSource.query(
            `INSERT INTO delivery_zones (code, name, estimated_time_min, boundary)
             VALUES ($1, $2, 30, polygon '((-68.30,-16.70),(-68.30,-16.30),(-68.00,-16.30),(-68.00,-16.70))')
             RETURNING delivery_zone_id`,
            [`DM${run}`.slice(0, 20), `Zona e2e demo ${run}`],
        );
        scope.zoneIds.push(delivery_zone_id);

        await putSetting('stop_service_minutes', '15');
        await putSetting('planning_margin_pct', '20');
        await putSetting('plan_working_days', '1,2,3,4,5,6,7');
        await putSetting('plan_non_working_dates', '');
        // Same-day slots must start after now: stretch the afternoon so the test also runs late in the day.
        await putSetting('delivery_window_end', '23:59');
        await putSetting('afternoon_window_end', '23:00');
        await putSetting('slot_duration_minutes', '60');
        await putSetting('service_min_operating_days', '0');
    }, 120_000);

    afterAll(async () => {
        for (const [key, value] of Object.entries(originalSettings)) {
            await dataSource.query(`UPDATE settings SET setting_value = $1 WHERE setting_key = $2`, [value, key]);
        }
        const batchIds: number[] = (await dataSource.query(
            `SELECT DISTINCT route_batch_id AS id FROM dispatches WHERE source_order_ref LIKE $1 AND route_batch_id IS NOT NULL`, [`${refPrefix}%`],
        )).map((r: { id: number }) => r.id);
        await withEventPurge(dataSource, { dispatchRefs: [`${refPrefix}%`], routeBatchIds: batchIds, userNames: [`${userPrefix}%_${run}`] });
        await dataSource.query(`DELETE FROM dispatches WHERE source_order_ref LIKE $1`, [`${refPrefix}%`]);
        if (batchIds.length) await dataSource.query(`DELETE FROM route_batches WHERE route_batch_id = ANY($1::int[])`, [batchIds]);
        await dataSource.query(`DELETE FROM vehicles WHERE vehicle_id = ANY($1::int[])`, [[...scope.vehicleIds]]);
        await dataSource.query(`DELETE FROM delivery_zones WHERE delivery_zone_id = ANY($1::int[])`, [scope.zoneIds]);
        await dataSource.query(`DELETE FROM users WHERE username LIKE $1`, [`${userPrefix}%_${run}`]);
        await app?.close();
    });

    it('runs order → plan → approvals → cutoff → driver sees today\'s route', async () => {
        // 1. The order, as the ERP intake leaves it (real generator: D0 service term with min 0).
        const generator = app.get(DispatchGenerator, { strict: false });
        const dispatchIds: number[] = [];
        for (const [i, km] of [1, 2].entries()) {
            const order: ConsolidatedOrder = {
                salesOrderId: `${refPrefix}${i + 1}`,
                confirmedAt: new Date().toISOString(),
                recipient: { name: 'Cliente Demo', phone: '70000000', email: 'demo@example.test' },
                deliveryAddress: { line: `Calle Demo ${i}`, location: { latitude: -16.52 - km * 0.01, longitude: -68.169 } },
                priority: 'normal',
                warehouseId: 'WH-LPZ-01',
                packages: [{ packageId: `PKG-${run}-${i}`, lengthCm: 20, widthCm: 20, heightCm: 20, grossWeightKg: 5 }],
                handlingConditions: [],
                evidencePolicy: 'hand_delivery_standard',
                physicallyPacked: true,
            };
            const created = await dataSource.transaction((manager) => generator.createFromConsolidated(order, { manager }));
            dispatchIds.push(created.dispatchId);
        }
        const events = await dataSource.query(`SELECT metadata FROM dispatch_events WHERE dispatch_id = $1 AND event_type = 'created'`, [dispatchIds[0]]);
        expect(events[0].metadata.serviceTerm.earliestDate).toBe(today);

        // 2. Plan generation: both orders in a batch for TODAY.
        const generate = await request(app.getHttpServer()).post(api('/planning/generate')).set(coord());
        expect(generate.status, JSON.stringify(generate.body)).toBe(200);
        const planned = await dataSource.query(
            `SELECT d.dispatch_id, d.route_batch_id, d.scheduled_window_start, b.shift_date::text AS shift_date, b.status, b.version
               FROM dispatches d JOIN route_batches b USING (route_batch_id) WHERE d.dispatch_id = ANY($1::int[])`, [dispatchIds]);
        expect(planned, JSON.stringify(generate.body)).toHaveLength(2);
        expect(planned.every((r: { shift_date: string }) => r.shift_date === today)).toBe(true);
        // Today's promised windows start after now, not at the 09:00 morning window.
        expect(planned.every((r: { scheduled_window_start: Date }) => r.scheduled_window_start.getTime() > Date.now() - 60_000)).toBe(true);
        const batchId = planned[0].route_batch_id as number;
        expect(planned.every((r: { route_batch_id: number }) => r.route_batch_id === batchId)).toBe(true);

        // 3. First approval (promises).
        const versions = async () => (await dataSource.query(
            `SELECT dispatch_id AS "dispatchId", version FROM dispatches WHERE dispatch_id = ANY($1::int[]) ORDER BY dispatch_id`, [dispatchIds]));
        const batchVersion = async () => (await dataSource.query(`SELECT version, status, proposed_driver_id FROM route_batches WHERE route_batch_id = $1`, [batchId]))[0];
        const first = await request(app.getHttpServer()).post(api(`/route-batches/${batchId}/approve-promises`)).set(coord())
            .send({ version: (await batchVersion()).version, dispatches: await versions() });
        expect(first.status, JSON.stringify(first.body)).toBe(200);

        // 4. Cutoff on the same day.
        const cutoff = await request(app.getHttpServer()).post(api('/planning/cutoff')).set(coord());
        expect(cutoff.status, JSON.stringify(cutoff.body)).toBe(200);
        expect(cutoff.body.summary.shiftDate).toBe(today);
        expect(cutoff.body.summary.pendingFinalReviewBatchIds, JSON.stringify(cutoff.body)).toContain(batchId);

        // 5. Second approval.
        const pending = await batchVersion();
        expect(pending.status).toBe('pending_final_review');
        const final = await request(app.getHttpServer()).post(api(`/route-batches/${batchId}/approve-final`)).set(coord())
            .send({ version: pending.version, dispatches: await versions() });
        expect(final.status, JSON.stringify(final.body)).toBe(200);

        // 6. The driver sees today's route.
        driverToken = (await request(app.getHttpServer()).post(api('/auth/login'))
            .send({ username: `${userPrefix}driver${driverIds.indexOf(final.body.driverId)}_${run}`, password: 'E2eTest1234' })).body.accessToken;
        const mine = await request(app.getHttpServer()).get(api('/dispatches/my-assignments')).set({ Authorization: `Bearer ${driverToken}` });
        expect(mine.status, JSON.stringify(mine.body)).toBe(200);
        expect(mine.body.data).toHaveLength(2);
    }, 120_000);
});
