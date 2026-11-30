// ST-385.2 — GET /reports/execution-incidents (KPI 3, «Despachos ejecutados con incidencia») contra una base real con el esquema de ST-385.1:
// vistas dispatch_execution_starts / dispatch_execution_incidents, trigger de hechos y avería mecánica que confirma la causa.
// Los datos viven en junio de 2021 y en zonas propias de la corrida; todas las consultas llevan `zoneId`, así que ningún otro dato las toca.
// Cifras esperadas, recalculadas a mano (zona MAIN, rango 2021-06-05..2021-06-30, días de Bolivia = UTC-4):
//   iniciaron en el rango (7): A, B, C, C2, D, E, H.  Fuera: G (inició 2021-06-04 23:59, un minuto antes), F (inició 2021-07-01 00:00, justo después).
//   H inicia a las 00:00 del 5 (borde incluido) y E a las 23:30 del 30 (borde incluido), con una incidencia el 2 de julio: cuenta, la cohorte va por el inicio.
//   con incidencia (5): A (3 eventos: 2 de cliente + 1 de producto), B (1 «otro»), C (1, confirmado por avería = vehículo), C2 (1 de cliente, SIN avería), E (1 de cliente) → 5/7 = 71.4
//   eventos (7) ≠ despachos afectados (5)
//   por causa (eventos / despachos): customer 4/3 (A, C2, E), dispatch 0/0, vehicle 1/1 (C), product 1/1 (A), other 1/1 (B): los despachos suman 6 > 5 porque A está en dos causas
//   por gravedad: low 5/4 (A, C, C2, E), high 2/2 (A, B). Cuenta como intento: 5/4; no cuenta: 2/2 (el producto dañado y la falla de empresa)
//   sin evento de inicio: Z (entregado sin evento) se cuenta aparte y no entra a la cohorte; X (incidencia estando «asignado») no tiene hecho
// El hueco conocido del contrato de ST-385.1: una avería respalda UNA sola incidencia (índice único), así que C2, otro despacho de la misma ruta con su
// propio reporte, queda con su causa congelada (cliente) y no `vehicle`. El back no inventa una atribución por ruta.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module.js';
import { AppConfig } from '../src/config/services/app.config.js';
import { HttpExceptionFilter } from '../src/shared/filters/index.js';
import { hashPassword } from '../src/shared/utils/crypto.util.js';
import { withEventPurge } from './helpers/purge-append-only-events.js';

const RANGE = { from: '2021-06-05', to: '2021-06-30' };
const utc = (day: string, time: string) => `2021-${day}T${time}:00Z`;

describe('GET /reports/execution-incidents (e2e, ST-385.2)', () => {
    let app: INestApplication;
    let db: DataSource;
    let prefix: string;
    const run = Date.now().toString(36).toUpperCase();
    const tag = 'e2e_ei_';
    const ref = `ST3852-${run}`;
    const tokens: Record<string, string> = {};
    const userIds: Record<string, number> = {};
    const zone = { MAIN: 0, NOSTART: 0, EMPTY: 0 };
    const dispatchOf: Record<string, number> = {};
    const incidentOf: Record<string, string[]> = {};
    const statusIds: Record<string, number> = {};
    const reasonIds: Record<string, number> = {};
    let deliveryTypeId = 0;
    let rescheduleReasonId = 0;
    let vehicleId = 0;
    let vehicleFailureId = 0;
    let ruleVersionId = 0;

    const http = () => request(app.getHttpServer());
    const api = (path: string) => `/${prefix}${path}`;
    const get = (query: Record<string, unknown>, role: string | null = 'supervisor') => {
        const req = http().get(api('/reports/execution-incidents')).query({ ...RANGE, zoneId: zone.MAIN, ...query });
        return role ? req.set('Authorization', `Bearer ${tokens[role]}`) : req;
    };
    const cause = (body: { summary: { byCause: { key: string; eventCount: number; dispatchCount: number }[] } }, key: string) => body.summary.byCause.find((entry) => entry.key === key);

    const insertDispatch = async (key: string, status: string, zoneId: number, windowEnd = utc('06-12', '20:00')) => {
        const [{ dispatch_id: id }] = await db.query(
            `INSERT INTO dispatches (dispatch_type_id, dispatch_status_id, delivery_zone_id, source_order_ref, delivery_address, scheduled_window_start, scheduled_window_end)
             VALUES ($1, $2, $3, $4, 'Dirección E2E ST-385.2', $5, $6) RETURNING dispatch_id`,
            [deliveryTypeId, statusIds[status], zoneId, `${ref}-${key}`, utc('06-12', '18:00'), windowEnd],
        );
        dispatchOf[key] = id;
    };
    const startEvent = (key: string, createdAt: string) =>
        db.query(
            `INSERT INTO dispatch_events (dispatch_id, event_type, actor_type, metadata, created_at) VALUES ($1, 'status_changed', 'user', $2::jsonb, $3)`,
            [dispatchOf[key], JSON.stringify({ previousStatus: 'out_for_delivery', status: 'in_transit' }), createdAt],
        );
    /** The trigger writes the fact only while the delivery is `in_transit`, so the dispatch is inserted that way and moved on afterwards. */
    const incident = async (key: string, reason: string, createdAt: string) => {
        const id = randomUUID();
        await db.query(`INSERT INTO dispatch_incidents (dispatch_incident_id, dispatch_id, incident_reason_id, created_at, updated_at) VALUES ($1, $2, $3, $4, $4)`, [id, dispatchOf[key], reasonIds[reason], createdAt]);
        (incidentOf[key] ??= []).push(id);
    };
    const moveTo = (key: string, status: string) => db.query(`UPDATE dispatches SET dispatch_status_id = $2 WHERE dispatch_id = $1`, [dispatchOf[key], statusIds[status]]);
    /** A delivery that went in transit at `startAt`, reported `incidents` while on the road and ended in `finalStatus`. */
    const delivery = async (key: string, startAt: string, incidents: [string, string][], finalStatus: string, zoneId = zone.MAIN) => {
        await insertDispatch(key, 'in_transit', zoneId);
        await startEvent(key, startAt);
        for (const [reason, at] of incidents) await incident(key, reason, at);
        await moveTo(key, finalStatus);
    };

    const createUser = async (key: string, role: string) => {
        const username = `${tag}${key}_${run}`;
        const [{ user_id: id }] = await db.query(
            `INSERT INTO users (role_id, full_name, username, password_hash, requires_pwd_change, active)
             VALUES ((SELECT role_id FROM roles WHERE name = $1), $2, $3, $4, FALSE, TRUE) RETURNING user_id`,
            [role, `ExecInc ${key} ${run}`, username, await hashPassword('E2eTest1234')],
        );
        userIds[key] = id as number;
        const res = await http().post(api('/auth/login')).send({ username, password: 'E2eTest1234' });
        tokens[key] = res.body.accessToken as string;
    };

    beforeAll(async () => {
        const moduleRef: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
        app = moduleRef.createNestApplication();
        prefix = app.get(AppConfig).apiPrefix;
        app.setGlobalPrefix(prefix);
        app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true, transformOptions: { enableImplicitConversion: false } }));
        app.useGlobalFilters(new HttpExceptionFilter());
        await app.init();
        db = moduleRef.get(DataSource);

        for (const [key, role] of [['coordinator', 'coordinator'], ['supervisor', 'supervisor'], ['admin', 'admin'], ['driver', 'driver']] as const) await createUser(key, role);
        for (const key of ['MAIN', 'NOSTART', 'EMPTY'] as const) {
            const [{ delivery_zone_id: id }] = await db.query(
                `INSERT INTO delivery_zones (code, name, estimated_time_min) VALUES ($1, $2, 60) RETURNING delivery_zone_id`, [`Z3852${run}${key}`, `E2E3852 ${run} ${key}`]);
            zone[key] = id;
        }
        for (const row of await db.query(`SELECT dispatch_status_id, name FROM dispatch_statuses`)) statusIds[row.name] = row.dispatch_status_id;
        for (const row of await db.query(`SELECT incident_reason_id, code FROM incident_reasons`)) reasonIds[row.code] = row.incident_reason_id;
        [{ dispatch_type_id: deliveryTypeId }] = await db.query(`SELECT dispatch_type_id FROM dispatch_types WHERE name = 'delivery'`);
        [{ reschedule_reason_id: rescheduleReasonId }] = await db.query(`SELECT reschedule_reason_id FROM reschedule_reasons WHERE code = 'RES-CLI-SELF'`);

        const ABSENT = 'INC-CUST-ABSENT';
        // A: three events (the same reason reported twice + a damaged product); its window changed once.
        await delivery('A', utc('06-10', '15:00'), [[ABSENT, utc('06-10', '15:30')], [ABSENT, utc('06-10', '15:31')], ['INC-PROD-DAMAGED', utc('06-10', '16:00')]], 'delivered');
        await db.query(
            `INSERT INTO dispatch_reschedules (dispatch_id, reschedule_reason_id, rescheduled_by_type, previous_window_start, previous_window_end, new_window_start, new_window_end)
             VALUES ($1, $2, 'system', $3, $4, $5, $6)`,
            [dispatchOf.A, rescheduleReasonId, utc('06-09', '18:00'), utc('06-09', '20:00'), utc('06-10', '18:00'), utc('06-10', '20:00')],
        );
        // B: a company failure (cause not confirmed: «other»).
        await delivery('B', utc('06-12', '15:00'), [['INC-COMP-FAILURE', utc('06-12', '15:20')]], 'delivered');
        // C: a customer-absent report that a valid mechanical breakdown confirms as vehicle; C2 is another delivery of the same trip with its own report and no breakdown.
        await delivery('C', utc('06-14', '15:00'), [[ABSENT, utc('06-14', '15:30')]], 'not_delivered');
        await delivery('C2', utc('06-14', '15:10'), [[ABSENT, utc('06-14', '15:40')]], 'delivered');
        // D: nothing happened. H: starts at 00:00 of the first day (included). E: starts at 23:30 of the last day and reports on 2 July (the cohort goes by the start).
        await delivery('D', utc('06-15', '15:00'), [], 'delivered');
        await delivery('H', utc('06-05', '04:00'), [], 'delivered');
        await delivery('E', utc('07-01', '03:30'), [[ABSENT, utc('07-02', '10:00')]], 'delivered');
        // Outside the cohort: G started one minute before the range, F right after it; both have an incident that must not be counted.
        await delivery('G', utc('06-05', '03:59'), [[ABSENT, utc('06-05', '04:30')]], 'delivered');
        await delivery('F', utc('07-01', '04:00'), [[ABSENT, utc('07-01', '05:00')]], 'delivered');
        // J: went in transit on 4 June, came back and went in transit again on 12 June, where it reported an incident. The FIRST time decides the period: it is in the
        // 4 June cohort (its fact says it started on the 4th), never in the range of the 12th.
        await insertDispatch('J', 'in_transit', zone.MAIN);
        await startEvent('J', utc('06-04', '15:00'));
        await startEvent('J', utc('06-12', '15:00'));
        await incident('J', ABSENT, utc('06-12', '15:30'));
        await moveTo('J', 'delivered');
        // X: an incident registered before the execution (the delivery is only «assigned»): no fact. Z: delivered with no start event: counted apart, not in the cohort.
        await insertDispatch('X', 'assigned', zone.MAIN);
        await incident('X', ABSENT, utc('06-10', '14:00'));
        await insertDispatch('Z', 'delivered', zone.MAIN);
        // The zone where the only delivery has no start event: N/D with its cause. The EMPTY zone has nothing: N/D empty_cohort.
        await insertDispatch('Y', 'delivered', zone.NOSTART);

        // C's incident is confirmed by a valid mechanical breakdown of a vehicle of the suite.
        [{ vehicle_id: vehicleId }] = await db.query(
            `INSERT INTO vehicles (vehicle_status_id, type, model, plate, capacity_kg, capacity_m3) VALUES (1, 'van', 'E2E', $1, 100, 5) RETURNING vehicle_id`, [`T${run}`.slice(0, 15)]);
        [{ vehicle_failure_event_id: vehicleFailureId }] = await db.query(
            `INSERT INTO vehicle_failure_events (event_uuid, vehicle_id, dispatch_incident_id, vehicle_incident_type_id, plate_snapshot, vehicle_type_snapshot,
                    incident_type_code_snapshot, severity_snapshot, classification, occurred_at)
             VALUES ($1, $2, $3, 1, 'E2E', 'van', 'MEC-GEN-01', 'critical', 'mechanical_breakdown', $4) RETURNING vehicle_failure_event_id`,
            [randomUUID(), vehicleId, incidentOf.C[0], utc('06-14', '15:30')],
        );

        // A rule for the zone, closed on 20 June: in force for a range that ends before it, gone for one that ends after it.
        // The database refuses a rule that starts in the past (and one that is born closed), so the insert trigger is off for this one transaction, as the
        // other append-only fixtures do (DDL is transactional: a failure turns it back on).
        await db.transaction(async (manager) => {
            await manager.query('ALTER TABLE kpi_rule_versions DISABLE TRIGGER trg_kpi_rule_versions_before_insert');
            [{ kpi_rule_version_id: ruleVersionId }] = await manager.query(
                `INSERT INTO kpi_rule_versions (kpi_id, delivery_zone_id, created_by, closed_by, target_value, critical_value, min_sample, evaluation_window_days, change_reason,
                        exception_justification, close_reason, valid_from, valid_to, closed_at)
                 VALUES ((SELECT kpi_id FROM kpis WHERE code = 'execution_incident_rate'), $1, $2, $2, 20, 40, 5, 30, 'E2E rule', 'E2E zone', 'E2E closed',
                         DATE '2021-06-01', DATE '2021-06-20', NOW())
                 RETURNING kpi_rule_version_id`,
                [zone.MAIN, userIds.admin],
            );
            await manager.query('ALTER TABLE kpi_rule_versions ENABLE TRIGGER trg_kpi_rule_versions_before_insert');
        });
    }, 60_000);

    afterAll(async () => {
        if (!db) return;
        try {
            await withEventPurge(db, { dispatchRefs: [`${ref}%`], routeBatchIds: [], userNames: [`${tag}%_${run}`] }, async (manager) => {
                await manager.query(`DELETE FROM vehicle_failure_events WHERE vehicle_id = $1`, [vehicleId]);
                await manager.query(`DELETE FROM kpi_rule_versions WHERE created_by = ANY($1::int[])`, [Object.values(userIds)]);
                await manager.query(`DELETE FROM dispatch_reschedules WHERE dispatch_id IN (SELECT dispatch_id FROM dispatches WHERE source_order_ref LIKE $1)`, [`${ref}%`]);
                await manager.query(`DELETE FROM dispatches WHERE source_order_ref LIKE $1`, [`${ref}%`]);
                await manager.query(`DELETE FROM vehicles WHERE vehicle_id = $1`, [vehicleId]);
                await manager.query(`DELETE FROM delivery_zones WHERE code LIKE $1`, [`Z3852${run}%`]);
                await manager.query(`DELETE FROM users WHERE username LIKE $1`, [`${tag}%_${run}`]);
            });
        } finally {
            await app?.close();
        }
    });

    describe('permissions', () => {
        it('401 without a token, 403 for the admin and the driver, 200 for the coordinator and the supervisor', async () => {
            expect((await get({}, null)).status).toBe(401);
            expect((await get({}, 'admin')).status).toBe(403);
            expect((await get({}, 'driver')).status).toBe(403);
            expect((await get({}, 'coordinator')).status).toBe(200);
            expect((await get({}, 'supervisor')).status).toBe(200);
        });

        it('a forbidden role gets no figure at all', async () => {
            const res = await get({}, 'driver');
            expect(res.body.kpi).toBeUndefined();
            expect(res.body.events).toBeUndefined();
        });
    });

    describe('the rate (the reference case, recomputed by hand)', () => {
        it('7 deliveries started, 5 with an incident → 71.4; the 7 events are apart from the 5 deliveries', async () => {
            const res = await get({});
            expect(res.status).toBe(200);
            expect(res.body.kpi).toMatchObject({
                code: 'execution_incident_rate', numerator: 5, denominator: 7, n: 7, value: 71.4, unit: 'percent', available: true, reason: null, dateBasis: 'execution_started_at',
            });
            expect(res.body.summary).toMatchObject({ startedDispatchCount: 7, affectedDispatchCount: 5, eventCount: 7 });
            expect(res.body.summary.eventCount).not.toBe(res.body.summary.affectedDispatchCount);
            expect(res.body.events.meta.total).toBe(7);
            expect(res.body.period).toEqual({ ...RANGE, timeZone: 'America/La_Paz' });
            expect(res.body.filters).toEqual({ zoneId: zone.MAIN, causalClass: null, severity: null, countsAsAttempt: null });
        });

        it('a delivery with three events adds one to the rate and three to the detail', async () => {
            const res = await get({ limit: 100 });
            const ofA = res.body.events.data.filter((item: { dispatchId: number }) => item.dispatchId === dispatchOf.A);
            expect(ofA).toHaveLength(3);
            expect(new Set(ofA.map((item: { dispatchIncidentId: string }) => item.dispatchIncidentId)).size).toBe(3);
        });

        it('the coordinator reads the same figure', async () => {
            expect((await get({}, 'coordinator')).body.kpi).toMatchObject({ numerator: 5, denominator: 7, value: 71.4 });
        });
    });

    describe('the causal breakdown', () => {
        it('events and deliveries by cause: the deliveries add up to more than the affected ones because A has two causes', async () => {
            const { body } = await get({});
            expect(body.summary.byCause.map((entry: { key: string }) => entry.key)).toEqual(['customer', 'dispatch', 'vehicle', 'product', 'other']);
            expect(cause(body, 'customer')).toMatchObject({ eventCount: 4, dispatchCount: 3 });
            expect(cause(body, 'dispatch')).toMatchObject({ eventCount: 0, dispatchCount: 0 });
            expect(cause(body, 'vehicle')).toMatchObject({ eventCount: 1, dispatchCount: 1 });
            expect(cause(body, 'product')).toMatchObject({ eventCount: 1, dispatchCount: 1 });
            expect(cause(body, 'other')).toMatchObject({ eventCount: 1, dispatchCount: 1 });
            const dispatchSum = body.summary.byCause.reduce((sum: number, entry: { dispatchCount: number }) => sum + entry.dispatchCount, 0);
            expect([dispatchSum, body.summary.affectedDispatchCount]).toEqual([6, 5]);
            expect(body.summary.byCause.reduce((sum: number, entry: { eventCount: number }) => sum + entry.eventCount, 0)).toBe(7);
        });

        it('by severity, and an incident that is not a failed attempt apart from the one that is', async () => {
            const { body } = await get({});
            expect(body.summary.bySeverity).toEqual([{ key: 'low', eventCount: 5, dispatchCount: 4 }, { key: 'high', eventCount: 2, dispatchCount: 2 }]);
            expect(body.summary.countingAsAttempt).toEqual({ eventCount: 5, dispatchCount: 4 });
            expect(body.summary.notCountingAsAttempt).toEqual({ eventCount: 2, dispatchCount: 2 });
        });

        it('the breakdown confirms the cause of C as vehicle without adding an event; the same trip\'s C2 stays with its own cause', async () => {
            const { body } = await get({ limit: 100 });
            const ofC = body.events.data.filter((item: { dispatchId: number }) => item.dispatchId === dispatchOf.C);
            expect(ofC).toHaveLength(1);
            expect(ofC[0]).toMatchObject({ causalClass: 'vehicle', confirmedByVehicleFailure: true, reasonCode: 'INC-CUST-ABSENT' });
            const ofC2 = body.events.data.filter((item: { dispatchId: number }) => item.dispatchId === dispatchOf.C2);
            expect(ofC2).toEqual([expect.objectContaining({ causalClass: 'customer', confirmedByVehicleFailure: false })]);
            expect(body.summary).toMatchObject({ confirmedByVehicleFailureEventCount: 1, unattributedEventCount: 1 });
        });

        it('a cause that nobody confirmed is «other», never a made-up attribution', async () => {
            const { body } = await get({ limit: 100 });
            const ofB = body.events.data.filter((item: { dispatchId: number }) => item.dispatchId === dispatchOf.B);
            expect(ofB).toEqual([expect.objectContaining({ causalClass: 'other', severity: 'high', countsAsAttempt: false })]);
        });
    });

    describe('period boundaries and what is outside the cohort', () => {
        it('the start decides: H at 00:00 of the first day and E at 23:30 of the last are in, G one minute before and F right after are out', async () => {
            const { body } = await get({ limit: 100 });
            const dispatchesWithEvents = new Set(body.events.data.map((item: { dispatchId: number }) => item.dispatchId));
            expect(dispatchesWithEvents.has(dispatchOf.E)).toBe(true);
            expect(dispatchesWithEvents.has(dispatchOf.G)).toBe(false);
            expect(dispatchesWithEvents.has(dispatchOf.F)).toBe(false);
            expect(body.kpi.denominator).toBe(7);
            const first = await get({ from: '2021-06-05', to: '2021-06-05' });
            expect(first.body.kpi).toMatchObject({ denominator: 1, numerator: 0, value: 0 });
            // 4 June (Bolivia): G (23:59) and J (11:00, its first time on the road) started; both reported an incident.
            const eve = await get({ from: '2021-06-04', to: '2021-06-04' });
            expect(eve.body.kpi).toMatchObject({ denominator: 2, numerator: 2, value: 100 });
        });

        it('a delivery that went back on the road starts once, the first time: J is in the 4 June cohort and not in the range of its second entry', async () => {
            const second = await get({ from: '2021-06-12', to: '2021-06-12', limit: 100 });
            expect(second.body.events.data.map((item: { dispatchId: number }) => item.dispatchId)).not.toContain(dispatchOf.J);
            expect(second.body.kpi.denominator).toBe(1); // B started on the 12th; J did not start again
            const first = await get({ from: '2021-06-04', to: '2021-06-04', limit: 100 });
            const ofJ = first.body.events.data.filter((item: { dispatchId: number }) => item.dispatchId === dispatchOf.J);
            expect(ofJ).toHaveLength(1);
            expect(ofJ[0].executionStartedAt).toBe('2021-06-04T15:00:00.000Z');
        });

        it('an incident registered before the execution has no fact and a delivery without a start event stays out of the cohort, counted apart', async () => {
            const { body } = await get({ limit: 100 });
            expect(body.events.data.map((item: { dispatchId: number }) => item.dispatchId)).not.toContain(dispatchOf.X);
            expect(body.withoutStartEventCount).toBe(1);
            expect(body.kpi.available).toBe(true);
        });

        it('another zone does not see these deliveries', async () => {
            const res = await get({ zoneId: zone.EMPTY });
            expect(res.body.events.data).toEqual([]);
        });
    });

    describe('N/D', () => {
        it('nothing started and nothing is missing: N/D empty_cohort, with the counts at zero and no made-up 0', async () => {
            const res = await get({ zoneId: zone.EMPTY });
            expect(res.status).toBe(200);
            expect(res.body.kpi).toMatchObject({ available: false, value: null, reason: 'empty_cohort', numerator: 0, denominator: 0, n: 0 });
            expect(res.body.events).toEqual({ data: [], meta: { page: 1, limit: 10, pages: 0, total: 0 } });
            expect(res.body.evaluation).toMatchObject({ status: 'informative', reason: 'no_rule' });
        });

        it('nothing started but a delivery lacks its start event: N/D execution_start_not_recorded', async () => {
            const res = await get({ zoneId: zone.NOSTART });
            expect(res.body.kpi).toMatchObject({ available: false, value: null, reason: 'execution_start_not_recorded', denominator: 0 });
            expect(res.body.withoutStartEventCount).toBe(1);
        });

        it('deliveries with no incident are a real 0, not N/D', async () => {
            const res = await get({ from: '2021-06-15', to: '2021-06-15' });
            expect(res.body.kpi).toMatchObject({ available: true, value: 0, numerator: 0, denominator: 1 });
        });
    });

    describe('filters', () => {
        it('the cause narrows the numerator and leaves the denominator, and a narrowed figure is not judged', async () => {
            const vehicle = await get({ causalClass: 'vehicle' });
            expect(vehicle.body.kpi).toMatchObject({ numerator: 1, denominator: 7, value: 14.3 });
            expect(vehicle.body.evaluation).toBeNull();
            expect(vehicle.body.events.meta.total).toBe(1);
            const customer = await get({ causalClass: 'customer' });
            expect(customer.body.kpi).toMatchObject({ numerator: 3, denominator: 7, value: 42.9 });
            expect(customer.body.filters.causalClass).toBe('customer');
        });

        it('severity and «counts as attempt»', async () => {
            expect((await get({ severity: 'high' })).body.kpi).toMatchObject({ numerator: 2, denominator: 7, value: 28.6 });
            expect((await get({ countsAsAttempt: 'false' })).body.kpi).toMatchObject({ numerator: 2, denominator: 7 });
            expect((await get({ countsAsAttempt: 'true' })).body.kpi).toMatchObject({ numerator: 4, denominator: 7, value: 57.1 });
        });

        it('all of them together', async () => {
            const res = await get({ causalClass: 'customer', severity: 'low', countsAsAttempt: 'true', timeZone: 'America/La_Paz' });
            expect(res.status).toBe(200);
            expect(res.body.kpi).toMatchObject({ numerator: 3, denominator: 7 });
        });
    });

    describe('pagination', () => {
        it('pages the events by the instant of the incident in both orders, and a page past the end is empty', async () => {
            const first = await get({ order: 'asc', limit: 3, page: 1 });
            expect(first.body.events.meta).toEqual({ page: 1, limit: 3, pages: 3, total: 7 });
            expect(first.body.events.data.map((item: { dispatchId: number }) => item.dispatchId)).toEqual([dispatchOf.A, dispatchOf.A, dispatchOf.A]);
            const second = await get({ order: 'asc', limit: 3, page: 2 });
            expect(second.body.events.data.map((item: { dispatchId: number }) => item.dispatchId)).toEqual([dispatchOf.B, dispatchOf.C, dispatchOf.C2]);
            const last = await get({ order: 'desc', limit: 1 });
            expect(last.body.events.data.map((item: { dispatchId: number }) => item.dispatchId)).toEqual([dispatchOf.E]);
            const past = await get({ limit: 3, page: 9 });
            expect(past.status).toBe(200);
            expect(past.body.events.data).toEqual([]);
            expect(past.body.events.meta.total).toBe(7);
        });

        it('the rate covers the whole cohort, not just the page', async () => {
            const res = await get({ limit: 1 });
            expect(res.body.kpi).toMatchObject({ numerator: 5, denominator: 7 });
            expect(res.body.events.data).toHaveLength(1);
        });
    });

    describe('the rule in force (versioned)', () => {
        it('a range that ends inside the rule is judged by it, with its version; the sample below the minimum is Sin datos', async () => {
            const judged = await get({ from: '2021-06-05', to: '2021-06-15' });
            expect(judged.body.kpi).toMatchObject({ numerator: 4, denominator: 6, value: 66.7 });
            expect(judged.body.evaluation).toMatchObject({ status: 'critical', label: 'Crítico', ruleVersionId, day: '2021-06-15', betterDirection: 'lower', sample: 6 });
            const small = await get({ from: '2021-06-14', to: '2021-06-15' });
            expect(small.body.kpi).toMatchObject({ numerator: 2, denominator: 3, value: 66.7 });
            expect(small.body.evaluation).toMatchObject({ status: 'no_data', reason: 'sample_below_minimum', ruleVersionId });
        });

        it('a range that ends after the rule was closed is not repainted by it: no rule, Informativo', async () => {
            const res = await get({});
            expect(res.body.evaluation).toMatchObject({ status: 'informative', reason: 'no_rule', ruleVersionId: null });
        });
    });

    // Review of ST-385.2: a period that has not ended was judged with the rule of its (future) last day, so a rule scheduled for tomorrow decided the
    // status of a month still running. The day is now capped at today in Bolivia. The rules are zone exceptions of the suite's own zone.
    describe('a period that has not ended is judged with the rule in force today', () => {
        const todayInBolivia = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/La_Paz', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
        const shift = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
        const publish = (body: Record<string, unknown>) =>
            http().post(api('/kpi-rules/execution_incident_rate/versions')).set('Authorization', `Bearer ${tokens.admin}`)
                .send({ evaluationWindowDays: 30, changeReason: 'E2E ST-385.2', deliveryZoneId: zone.MAIN, exceptionJustification: 'E2E zone', ...body });

        it('a future end date uses the rule of today (target 5), never the one that starts tomorrow (target 80); a past one keeps the rule of its last day', async () => {
            const today = todayInBolivia();
            const tomorrow = shift(today, 1);
            const current = await publish({ targetValue: 5, criticalValue: 10, minSample: 1, validFrom: today });
            expect(current.status, JSON.stringify(current.body)).toBe(201);
            const scheduled = await publish({ targetValue: 80, criticalValue: 90, minSample: 1, validFrom: tomorrow });
            expect(scheduled.status, JSON.stringify(scheduled.body)).toBe(201);
            expect(scheduled.body.ruleVersionId).not.toBe(current.body.ruleVersionId);

            const running = await get({ from: shift(today, -3), to: shift(today, 30) });
            expect(running.status).toBe(200);
            expect(running.body.evaluation).toMatchObject({ day: today, ruleVersionId: current.body.ruleVersionId, rule: { targetValue: 5, criticalValue: 10 } });

            const endsToday = await get({ from: shift(today, -3), to: today });
            expect(endsToday.body.evaluation).toMatchObject({ day: today, ruleVersionId: current.body.ruleVersionId });

            // Yesterday no rule was in force (the first one starts today): the past is not repainted by it.
            const past = await get({ from: shift(today, -5), to: shift(today, -1) });
            expect(past.body.evaluation).toMatchObject({ day: shift(today, -1), status: 'informative', reason: 'no_rule', ruleVersionId: null });
        });
    });

    describe('contract', () => {
        it('has the documented fields, carries no personal data, no evidence and no URL', async () => {
            const res = await get({ limit: 2 });
            expect(Object.keys(res.body).sort()).toEqual(['events', 'evaluation', 'filters', 'kpi', 'period', 'sources', 'summary', 'withoutStartEventCount'].sort());
            expect(Object.keys(res.body.events.data[0]).sort()).toEqual([
                'causalClass', 'confirmedByVehicleFailure', 'countsAsAttempt', 'dispatchId', 'dispatchIncidentId', 'executionStartedAt', 'occurredAt', 'reasonCode', 'reconstructed', 'severity',
            ]);
            const text = JSON.stringify(res.body);
            for (const forbidden of ['Dirección', 'description', 'evidence', 'trackingCode', 'http', 'plate', 'driver', 'customer_']) expect(text).not.toContain(forbidden);
        });
    });

    describe('validation', () => {
        it('400 for a reversed range, a range over 366 days, a missing date, another time zone, a bad cause, severity, flag, page size or order', async () => {
            const reversed = await get({ from: '2021-06-30', to: '2021-06-05' });
            expect(reversed.status).toBe(400);
            expect(reversed.body.error).toBe('INVALID_DATE_RANGE');
            const long = await get({ from: '2020-01-01', to: '2021-06-30' });
            expect(long.status).toBe(400);
            expect(long.body.error).toBe('DATE_RANGE_TOO_LARGE');
            for (const bad of [{ from: undefined }, { timeZone: 'UTC' }, { causalClass: 'weather' }, { severity: 'medium' }, { countsAsAttempt: 'maybe' }, { limit: 101 }, { order: 'sideways' }, { zoneId: 0 }]) {
                expect((await get(bad)).status, JSON.stringify(bad)).toBe(400);
            }
        });
    });

    // Last on purpose: it voids the breakdown, which changes the cause of C for every test after it.
    describe('a voided breakdown gives the cause back (the past is not rewritten, the event is not counted twice)', () => {
        it('without the breakdown C is a customer incident again; the events and the rate do not move', async () => {
            await db.query(`UPDATE vehicle_failure_events SET voided_at = NOW(), void_reason = 'E2E void' WHERE vehicle_failure_event_id = $1`, [vehicleFailureId]);
            const { body } = await get({});
            expect(cause(body, 'vehicle')).toMatchObject({ eventCount: 0, dispatchCount: 0 });
            expect(cause(body, 'customer')).toMatchObject({ eventCount: 5, dispatchCount: 4 });
            expect(body.summary).toMatchObject({ eventCount: 7, affectedDispatchCount: 5, confirmedByVehicleFailureEventCount: 0 });
            expect(body.kpi).toMatchObject({ numerator: 5, denominator: 7, value: 71.4 });
        });
    });
});
