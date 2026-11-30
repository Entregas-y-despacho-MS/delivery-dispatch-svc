// ST-386.2 — Backend: calcular ambos KPI y alertas de placa (HTTP + PostgreSQL).
//
// Fallas por 100 jornadas-vehículo: las jornadas y las fallas nacen de los endpoints reales (inicio de ruta y registro de
// mantenimiento). Retrasos atribuibles: el historial de la asignación (promesa, manifiesto, aceptación de la ruta) se siembra
// con fechas de 2019, donde ninguna otra suite deja datos, para comparar contra cifras resueltas a mano.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { v7 as uuidv7 } from 'uuid';
import { KpiEventAlertsService } from '../src/app/kpi-rules/services/kpi-event-alerts.service.js';
import { todayInOperatingTimeZone } from '../src/modules/dispatch/dispatches/utils/operating-date.util.js';
import { AuditE2eHarness, type AuditRoleKey } from './helpers/audit-e2e.harness.js';
import { withEventPurge } from './helpers/purge-append-only-events.js';

const DAY = '2019-03-12';
const at = (time: string, day = DAY) => `${day}T${time}:00-04:00`;

describe('fallas de flota y retrasos atribuibles (e2e, ST-386.2)', { timeout: 60_000 }, () => {
    const h = new AuditE2eHarness('fleet-exposure');
    const run = Date.now().toString(36).toUpperCase();
    const tag = `ST3862-${run}`;
    const vehicleType = `e2e-${run}`.slice(0, 50);
    const today = todayInOperatingTimeZone();
    const vehicles: { id: number; plate: string }[] = [];
    const batchIds: number[] = [];
    const dispatchIds: number[] = [];
    const extraUsers: string[] = [];
    const drivers: { id: number; name: string; token: string }[] = [];
    const zoneIds: number[] = [];
    const typeIds: Record<string, number> = {};
    const incidentTypes: Record<string, number> = {};
    let sequence = 0;

    const url = (path: string) => `/${h.api}${path}`;
    const http = () => request(h.app.getHttpServer());
    const get = (path: string, who: AuditRoleKey = 'coordinator') => http().get(url(path)).set({ Authorization: `Bearer ${h.users[who].token}` });
    const post = (path: string, body: object, who: AuditRoleKey = 'coordinator', correlation = h.correlation()) =>
        http().post(url(path)).set({ Authorization: `Bearer ${h.users[who].token}`, 'X-Request-Id': correlation }).send(body);

    beforeAll(async () => {
        await h.start(['admin', 'coordinator', 'supervisor', 'driver']);
        for (const row of await h.db.query(`SELECT name, dispatch_type_id FROM dispatch_types`)) typeIds[row.name] = row.dispatch_type_id;
        for (const row of await h.db.query(`SELECT code, vehicle_incident_type_id FROM vehicle_incident_types`)) incidentTypes[row.code] = row.vehicle_incident_type_id;
        const [{ vehicle_status_id: active }] = await h.db.query(`SELECT vehicle_status_id FROM vehicle_statuses WHERE name = 'active'`);
        for (const index of [1, 2]) {
            const plate = `F${run.slice(-6)}-${index}`;
            const [{ vehicle_id: id }] = await h.db.query(
                `INSERT INTO vehicles (vehicle_status_id, type, model, plate, capacity_kg, capacity_m3) VALUES ($1, $2, 'e2e', $3, 500, 5) RETURNING vehicle_id`,
                [active, vehicleType, plate],
            );
            vehicles.push({ id, plate });
        }
        // Two drivers whose names sort the opposite way of their creation, to prove the list is ordered by name.
        for (const name of ['Zulema', 'Ana']) {
            const username = `${tag}-${name}`.toLowerCase();
            extraUsers.push(username);
            const [{ password_hash: hash }] = await h.db.query(`SELECT password_hash FROM users WHERE user_id = $1`, [h.users.driver.id]);
            const [{ user_id: id }] = await h.db.query(
                `INSERT INTO users (role_id, full_name, username, password_hash, requires_pwd_change) VALUES ($1, $2, $3, $4, false) RETURNING user_id`,
                [h.roles.driver, `${name} ${tag}`, username, hash],
            );
            drivers.push({ id, name: `${name} ${tag}`, token: await h.login(username, h.password) });
        }
    }, 60_000);

    afterAll(async () => {
        if (h.db?.isInitialized) {
            const vehicleIds = vehicles.map(({ id }) => id);
            await withEventPurge(h.db, { dispatchRefs: [`${tag}%`], routeBatchIds: batchIds }, async (manager) => {
                // The KPI rules of this suite are real: their alerts (also of plates that are not ours) and then the rules go.
                const authors = Object.values(h.users).map((user) => user.id);
                await manager.query(
                    `DELETE FROM operational_alerts WHERE vehicle_id = ANY($1::int[])
                        OR (kind = 'kpi_event_count' AND detail->>'ruleVersionId' IN (SELECT kpi_rule_version_id::text FROM kpi_rule_versions WHERE created_by = ANY($2::int[])))`,
                    [vehicleIds, authors],
                );
                await manager.query(`DELETE FROM kpi_rule_versions WHERE created_by = ANY($1::int[])`, [authors]);
                await manager.query(`DELETE FROM delivery_zones WHERE delivery_zone_id = ANY($1::int[])`, [zoneIds]);
                await manager.query(`DELETE FROM vehicle_failure_events WHERE vehicle_id = ANY($1::int[])`, [vehicleIds]);
                await manager.query(`DELETE FROM vehicle_operating_days WHERE vehicle_id = ANY($1::int[])`, [vehicleIds]);
                await manager.query(`DELETE FROM outbound_messages WHERE payload #>> '{data,salesOrderId}' LIKE $1`, [`${tag}%`]);
                await manager.query(`DELETE FROM dispatches WHERE source_order_ref LIKE $1`, [`${tag}%`]);
                await manager.query(`DELETE FROM route_batches WHERE route_batch_id = ANY($1::int[])`, [batchIds]);
                await manager.query(`DELETE FROM vehicle_maintenances WHERE vehicle_id = ANY($1::int[])`, [vehicleIds]);
                await manager.query(`DELETE FROM vehicles WHERE vehicle_id = ANY($1::int[])`, [vehicleIds]);
                await manager.query(`DELETE FROM users WHERE username = ANY($1::text[])`, [extraUsers]);
            });
        }
        await h.close();
    }, 60_000);

    async function batch(driverId: number, vehicleId: number, shiftDate: string, status = 'confirmed'): Promise<number> {
        const [{ route_batch_id: id }] = await h.db.query(
            `INSERT INTO route_batches (status, driver_id, vehicle_id, shift_date, accepted_at) VALUES ($1, $2, $3, $4, NOW()) RETURNING route_batch_id`,
            [status, driverId, vehicleId, shiftDate],
        );
        batchIds.push(id);
        return id;
    }

    async function dispatch(status: string, routeBatchId: number | null, extra: { closedAt?: string } = {}): Promise<number> {
        const reference = `${tag}-${++sequence}`;
        const [{ dispatch_id: id }] = await h.db.query(
            `INSERT INTO dispatches (dispatch_type_id, dispatch_status_id, route_batch_id, sequence_order, source_order_ref, delivery_address, tracking_code, closed_at)
             SELECT $1, dispatch_status_id, $3, $7, $4, 'e2e address', $5, $6 FROM dispatch_statuses WHERE name = $2 RETURNING dispatch_id`,
            [typeIds.delivery, status, routeBatchId, reference, `DSP-2088-${String((Date.now() % 90_000) + sequence).padStart(5, '0')}`, extra.closedAt ?? null, sequence],
        );
        dispatchIds.push(id);
        return id;
    }

    describe('fallas por 100 jornadas-vehículo', () => {
        let routeBatchId: number;
        let failureAt: string;
        const maintenance = (body: object, who: AuditRoleKey = 'coordinator') => post('/vehicle-maintenances', { description: `${tag} falla`, ...body }, who);
        const failuresOf = async (vehicleId: number) => await h.db.query(`SELECT * FROM vehicle_failure_events WHERE vehicle_id = $1 ORDER BY vehicle_failure_event_id`, [vehicleId]);
        const report = async (query = '') => (await get(`/reports/fleet-failures?from=${today}&to=${today}&vehicleType=${vehicleType}${query}`)).body;

        beforeAll(async () => {
            routeBatchId = await batch(drivers[0]!.id, vehicles[0]!.id, today);
            const stop = await dispatch('assigned', routeBatchId);
            await h.db.query(`INSERT INTO dispatch_packages (dispatch_id, external_package_id, length_cm, width_cm, height_cm, gross_weight_kg) VALUES ($1, $2, 20, 20, 20, 5)`, [stop, `${tag}-PKG`]);
        });

        it('sin jornadas el indicador es N/D, nunca 0', async () => {
            expect(await report()).toMatchObject({ value: null, nd: 'no_operating_days', vehicleDays: 0, failures: 0 });
        });

        it('iniciar la ruta registra una jornada del vehículo, una sola por día aunque se reintente', async () => {
            const eventId = uuidv7();
            for (let attempt = 0; attempt < 2; attempt++) {
                const response = await http().post(url(`/route-batches/${routeBatchId}/start`)).set({ Authorization: `Bearer ${drivers[0]!.token}` }).send({ eventId });
                expect(response.status, JSON.stringify(response.body)).toBe(200);
            }
            const days = await h.db.query(`SELECT to_char(shift_date, 'YYYY-MM-DD') AS day, route_batch_id, reconstructed FROM vehicle_operating_days WHERE vehicle_id = $1`, [vehicles[0]!.id]);
            expect(days).toEqual([{ day: today, route_batch_id: routeBatchId, reconstructed: false }]);
            expect(await report()).toMatchObject({ value: 0, nd: null, vehicleDays: 1, failures: 0 });
        });

        it('el mantenimiento con la hora real guarda la falla con la ruta, el repartidor y la placa de ese momento', async () => {
            failureAt = new Date().toISOString();
            const response = await maintenance({ vehicleId: vehicles[0]!.id, vehicleIncidentTypeId: incidentTypes['TIR-DAM-01'], failureOccurredAt: failureAt, failureClassification: 'mechanical_breakdown' });
            expect(response.status, JSON.stringify(response.body)).toBe(201);
            const [failure] = await failuresOf(vehicles[0]!.id);
            expect(failure).toMatchObject({
                route_batch_id: routeBatchId, driver_id: drivers[0]!.id, plate_snapshot: vehicles[0]!.plate, vehicle_type_snapshot: vehicleType,
                incident_type_code_snapshot: 'TIR-DAM-01', severity_snapshot: 'moderate', classification: 'mechanical_breakdown',
                vehicle_maintenance_id: response.body.id, recorded_by_user_id: h.users.coordinator.id,
            });
            expect(failure.route_manifest_id).toEqual(expect.any(Number));
            expect((failure.occurred_at as Date).toISOString()).toBe(failureAt);
        });

        it('datos incompletos, en el futuro, repetidos o de otra ruta se rechazan sin guardar el mantenimiento', async () => {
            const count = async () => (await h.db.query(`SELECT COUNT(*)::int AS n FROM vehicle_maintenances WHERE vehicle_id = $1`, [vehicles[0]!.id]))[0].n as number;
            const before = await count();
            const base = { vehicleId: vehicles[0]!.id, vehicleIncidentTypeId: incidentTypes['TIR-DAM-01'] };
            const cases: [object, number, string | undefined][] = [
                [{ failureOccurredAt: failureAt }, 422, 'VEHICLE_FAILURE_DATA_INCOMPLETE'],
                [{ failureClassification: 'accident' }, 422, 'VEHICLE_FAILURE_DATA_INCOMPLETE'],
                [{ failureOccurredAt: new Date(Date.now() + 3_600_000).toISOString(), failureClassification: 'accident' }, 422, 'VEHICLE_FAILURE_TIME_INVALID'],
                [{ failureOccurredAt: failureAt, failureClassification: 'mechanical_breakdown' }, 409, 'VEHICLE_FAILURE_DUPLICATE'],
                [{ failureOccurredAt: new Date().toISOString(), failureClassification: 'mechanical_breakdown', dispatchIncidentId: uuidv7() }, 422, 'VEHICLE_FAILURE_INCIDENT_INVALID'],
                [{ failureOccurredAt: today, failureClassification: 'accident' }, 400, undefined],
                [{ failureOccurredAt: failureAt, failureClassification: 'flat' }, 400, undefined],
            ];
            for (const [extra, status, error] of cases) {
                const response = await maintenance({ ...base, ...extra });
                expect(response.status, JSON.stringify([extra, response.body])).toBe(status);
                if (error) expect(response.body.error).toBe(error);
            }
            expect(await count()).toBe(before);
            expect(await failuresOf(vehicles[0]!.id)).toHaveLength(1);
        });

        it('sin los datos de la falla el mantenimiento se guarda igual y no agrega falla', async () => {
            expect((await maintenance({ vehicleId: vehicles[0]!.id, vehicleIncidentTypeId: incidentTypes['MNT-OVD-01'] })).status).toBe(201);
            expect(await failuresOf(vehicles[0]!.id)).toHaveLength(1);
        });

        it('accidente, rutina y avería fuera de operación quedan aparte; dos averías en una jornada dan 200 por cada 100', async () => {
            const send = async (occurredAt: string, classification: string) => {
                const response = await maintenance({ vehicleId: vehicles[0]!.id, vehicleIncidentTypeId: incidentTypes['TIR-DAM-01'], failureOccurredAt: occurredAt, failureClassification: classification });
                expect(response.status, JSON.stringify(response.body)).toBe(201);
            };
            await send(new Date().toISOString(), 'accident');
            await send(new Date().toISOString(), 'routine_maintenance');
            // Before the route started: it did not happen during an operation.
            await send(new Date(Date.parse(failureAt) - 3_600_000).toISOString(), 'mechanical_breakdown');
            await send(new Date().toISOString(), 'mechanical_breakdown');

            const body = await report();
            expect(body).toMatchObject({ failures: 2, vehicleDays: 1, vehicles: 1, value: 200, unit: 'per_100_vehicle_days' });
            expect(body.evaluation).toMatchObject({ code: 'vehicle_breakdown_rate', sample: 1 });
            expect(body.leftOut).toMatchObject({ accidents: 1, routineMaintenance: 1 });
            expect(body.trend).toEqual([expect.objectContaining({ failures: 2, vehicleDays: 1, value: 200 })]);
        });

        it('el detalle por placa y sus eventos cuadran con el total', async () => {
            const list = (await get(`/reports/fleet-failures/vehicles?from=${today}&to=${today}&vehicleType=${vehicleType}`)).body;
            expect(list.meta).toMatchObject({ total: 1 });
            expect(list.data[0]).toMatchObject({ plate: vehicles[0]!.plate, vehicleDays: 1, failures: 2, moderate: 2, critical: 0, value: 200, openInspectionAlert: false });
            expect(list.data[0].lastFailureAt).toEqual(expect.any(String));
            expect(list.data[0].lastMaintenanceId).toEqual(expect.any(Number));
            const events = (await get(`/reports/fleet-failures/vehicles/${vehicles[0]!.id}/events?from=2019-01-01&to=2019-12-31`)).body;
            expect(events.data).toEqual([]);
            const mine = (await get(`/reports/fleet-failures/vehicles/${vehicles[0]!.id}/events?from=${today}&to=${today}&limit=100`)).body.data;
            expect(mine.filter((event: { countsAsFailure: boolean }) => event.countsAsFailure)).toHaveLength(2);
        });

        it('anular una falla la saca del indicador, queda auditada, no se anula dos veces y permite registrar la correcta', async () => {
            const [failure] = await failuresOf(vehicles[0]!.id);
            const correlation = h.correlation();
            const first = await post(`/vehicle-failures/${failure.vehicle_failure_event_id}/void`, { reason: 'Registrada por error' }, 'supervisor', correlation);
            expect(first.status, JSON.stringify(first.body)).toBe(200);
            const second = await post(`/vehicle-failures/${failure.vehicle_failure_event_id}/void`, { reason: 'otra vez' });
            expect([second.status, second.body.error]).toEqual([409, 'VEHICLE_FAILURE_ALREADY_VOIDED']);
            expect((await post('/vehicle-failures/2147483000/void', { reason: 'x' })).status).toBe(404);
            expect((await post(`/vehicle-failures/${failure.vehicle_failure_event_id}/void`, { reason: '   ' })).status).toBe(400);
            expect(await report()).toMatchObject({ failures: 1, value: 100, leftOut: expect.objectContaining({ voided: 1 }) });
            await vi.waitFor(async () => {
                const rows = await h.db.query(`SELECT action, entity_id, result FROM admin_audit_events WHERE correlation_id = $1`, [correlation]);
                expect(rows).toEqual([{ action: 'vehicle_failure.voided', entity_id: String(failure.vehicle_failure_event_id), result: 'success' }]);
            });
            const again = await maintenance({ vehicleId: vehicles[0]!.id, vehicleIncidentTypeId: incidentTypes['TIR-DAM-01'], failureOccurredAt: failureAt, failureClassification: 'mechanical_breakdown' });
            expect(again.status, JSON.stringify(again.body)).toBe(201);
            expect(await report()).toMatchObject({ failures: 2, value: 200 });
        });

        it('la alerta de inspección es una por placa, no cambia la tasa y reconocerla no la repite ese día', async () => {
            // The second plate gets its two breakdowns on a route of its own.
            const second = await batch(drivers[1]!.id, vehicles[1]!.id, today);
            const stop = await dispatch('assigned', second);
            await h.db.query(`INSERT INTO dispatch_packages (dispatch_id, external_package_id, length_cm, width_cm, height_cm, gross_weight_kg) VALUES ($1, $2, 20, 20, 20, 5)`, [stop, `${tag}-PKG2`]);
            const started = await http().post(url(`/route-batches/${second}/start`)).set({ Authorization: `Bearer ${drivers[1]!.token}` }).send({ eventId: uuidv7() });
            expect(started.status, JSON.stringify(started.body)).toBe(200);
            for (let index = 0; index < 2; index++) {
                expect((await maintenance({ vehicleId: vehicles[1]!.id, vehicleIncidentTypeId: incidentTypes['TIR-DAM-01'], failureOccurredAt: new Date().toISOString(), failureClassification: 'mechanical_breakdown' })).status).toBe(201);
            }
            const before = await report();

            // A real global rule, set through the API. It must not replace the one of somebody else.
            const [{ kpi_id: kpiId }] = await h.db.query(`SELECT kpi_id FROM kpis WHERE code = 'vehicle_breakdown_rate'`);
            expect(await h.db.query(`SELECT 1 FROM kpi_rule_versions WHERE kpi_id = $1 AND valid_to IS NULL`, [kpiId]), 'there is already an open rule of this indicator').toEqual([]);
            const limits = { targetValue: 50, criticalValue: 150, minSample: 2, evaluationWindowDays: 30, changeReason: tag, validFrom: today };
            const created = await post('/kpi-rules/vehicle_breakdown_rate/versions', { ...limits, alertCountThreshold: 2, alertWindowDays: 7 }, 'admin');
            expect(created.status, JSON.stringify(created.body)).toBe(201);
            const ruleVersionId = created.body.ruleVersionId as number;

            // The events of this indicator have no zone: the API refuses an exception with an extra alert, and one written
            // straight into the database is never evaluated.
            const [{ delivery_zone_id: zoneId }] = await h.db.query(
                `INSERT INTO delivery_zones (code, name, estimated_time_min) VALUES ($1, $2, 30) RETURNING delivery_zone_id`,
                [`Z${run.slice(-8)}`, `Zona ${tag}`],
            );
            zoneIds.push(zoneId);
            const refused = await post('/kpi-rules/vehicle_breakdown_rate/versions', { ...limits, deliveryZoneId: zoneId, exceptionJustification: tag, alertCountThreshold: 1, alertWindowDays: 7 }, 'admin');
            expect([refused.status, refused.body.error]).toEqual([400, 'INVALID_KPI_RULE_ALERT']);
            await h.db.query(
                `INSERT INTO kpi_rule_versions (kpi_id, delivery_zone_id, created_by, target_value, critical_value, min_sample, evaluation_window_days, alert_count_threshold, alert_window_days, change_reason, exception_justification, valid_from)
                 VALUES ($1, $2, $3, 50, 150, 2, 30, 1, 7, $4, $4, $5::date)`,
                [kpiId, zoneId, h.users.admin.id, tag, today],
            );
            const alerts = async () => await h.db.query(
                `SELECT operational_alert_id, vehicle_id, status, detail FROM operational_alerts WHERE kind = 'kpi_event_count' AND vehicle_id = ANY($1::int[]) ORDER BY vehicle_id, operational_alert_id`,
                [vehicles.map(({ id }) => id)],
            );
            await h.app.get(KpiEventAlertsService).evaluate();
            await h.app.get(KpiEventAlertsService).evaluate();
            const raised = await alerts();
            expect(raised.map((alert: { vehicle_id: number }) => alert.vehicle_id)).toEqual(vehicles.map(({ id }) => id));
            expect(raised[1].detail).toMatchObject({ plate: vehicles[1]!.plate, eventCount: 2, threshold: 2, windowDays: 7, ruleVersionId, scope: 'global' });
            expect(await h.db.query(`SELECT 1 FROM operational_alerts WHERE kind = 'kpi_event_count' AND kpi_id = $1 AND zone_id IS NOT NULL`, [kpiId])).toEqual([]);

            const acknowledged = await http().patch(url(`/alerts/${raised[0].operational_alert_id}/acknowledge`)).set({ Authorization: `Bearer ${h.users.supervisor.token}` });
            expect(acknowledged.status, JSON.stringify(acknowledged.body)).toBe(200);
            await h.app.get(KpiEventAlertsService).evaluate();
            expect(await alerts()).toHaveLength(2);
            expect(await report()).toMatchObject({ failures: before.failures, vehicleDays: before.vehicleDays, value: before.value });
        });

        // 1 — it uses the rule of the previous test (minimum sample: 2 vehicle-days).
        it('cada placa se califica con su propia muestra: bajo el mínimo es «Sin datos» y sobre él se juzga', async () => {
            const yesterday = new Date(Date.parse(`${today}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
            const earlier = await batch(drivers[1]!.id, vehicles[1]!.id, yesterday, 'closed');
            await h.db.query(
                `INSERT INTO vehicle_operating_days (vehicle_id, shift_date, route_batch_id, first_started_at) VALUES ($1, $2, $3, $4)`,
                [vehicles[1]!.id, yesterday, earlier, `${yesterday}T09:00:00-04:00`],
            );
            const list = (await get(`/reports/fleet-failures/vehicles?from=${yesterday}&to=${today}&vehicleType=${vehicleType}`)).body;
            expect(list.data[0]).toMatchObject({ plate: vehicles[0]!.plate, vehicleDays: 1, evaluation: { status: 'no_data', reason: 'sample_below_minimum', sample: 1 } });
            expect(list.data[1]).toMatchObject({ plate: vehicles[1]!.plate, vehicleDays: 2, value: 100, evaluation: { status: 'warning', reason: null, sample: 2 } });
        });

        it('solo coordinador y supervisor; el rango se valida', async () => {
            const path = `/reports/fleet-failures?from=${today}&to=${today}`;
            expect((await http().get(url(path))).status).toBe(401);
            expect((await get(path, 'driver')).status).toBe(403);
            expect((await get(path, 'supervisor')).status).toBe(200);
            expect((await post('/vehicle-failures/1/void', { reason: 'x' }, 'driver')).status).toBe(403);
            const inverted = await get(`/reports/fleet-failures?from=${today}&to=2019-01-01`);
            expect([inverted.status, inverted.body.error]).toEqual([400, 'INVALID_REPORT_DATE_RANGE']);
        });
    });

    describe('retrasos atribuibles al repartidor', () => {
        const cases: Record<string, number> = {};
        const window = { start: at('09:00'), end: at('11:00') };
        const query = `from=${DAY}&to=${DAY}`;
        const report = async (extra = '') => (await get(`/reports/driver-delays?${query}${extra}`)).body;
        const confirm = (dispatchId: number, cause: string, who: AuditRoleKey = 'coordinator', correlation?: string) =>
            post(`/dispatches/${dispatchId}/delay-causes`, { cause, reason: `${tag} ${cause}` }, who, correlation);

        async function manifest(routeBatchId: number, driverId: number, stops: [number, string][], createdAt: string, version = 1, kind = 'confirmed') {
            const [{ route_manifest_id: id }] = await h.db.query(
                `INSERT INTO route_manifests (route_batch_id, manifest_version, kind, route_version, vehicle_id, driver_id, created_at, reason)
                 VALUES ($1, $2, $3, 1, $4, $5, $6, $7) RETURNING route_manifest_id`,
                [routeBatchId, version, kind, vehicles[0]!.id, driverId, createdAt, kind === 'revised' ? 'e2e' : null],
            );
            for (const [dispatchId, state] of stops) {
                await h.db.query(
                    `INSERT INTO route_manifest_stops (route_manifest_id, dispatch_id, dispatch_type_id, sequence_order, stop_state, exclusion_code) VALUES ($1, $2, $3, 1, $4, $5)`,
                    [id, dispatchId, typeIds.delivery, state, state === 'excluded' ? 'cotejo_failed' : null],
                );
            }
        }
        const accept = (routeBatchId: number, driverId: number, createdAt: string) => h.db.query(
            `INSERT INTO route_batch_events (route_batch_id, event_type, actor_user_id, actor_type, reason, metadata, created_at) VALUES ($1, 'batch_accepted', $2, 'user', 'e2e', '{}', $3)`,
            [routeBatchId, driverId, createdAt],
        );
        const promise = (dispatchId: number) => h.db.query(
            `INSERT INTO dispatch_promise_events (dispatch_id, event_type, source, window_start, window_end, effective_at) VALUES ($1, 'promised', 'approval', $2, $3, $4)`,
            [dispatchId, window.start, window.end, at('07:00', '2019-03-11')],
        );

        beforeAll(async () => {
            const [zulema, ana] = drivers as [typeof drivers[number], typeof drivers[number]];
            const main = await batch(zulema.id, vehicles[0]!.id, '2019-03-12', 'closed');
            const other = await batch(ana.id, vehicles[1]!.id, '2019-03-12', 'closed');
            const unaccepted = await batch(zulema.id, vehicles[0]!.id, '2019-03-13', 'closed');
            const acceptedLate = await batch(zulema.id, vehicles[0]!.id, '2019-03-14', 'closed');

            cases.onTime = await dispatch('delivered', main, { closedAt: at('10:00') });
            cases.late = await dispatch('in_transit', main);
            cases.deliveredLate = await dispatch('delivered', main, { closedAt: at('12:00') });
            cases.moved = await dispatch('not_delivered', other);
            cases.heldBack = await dispatch('assigned', main);
            cases.cotejo = await dispatch('assigned', main);
            cases.notAccepted = await dispatch('assigned', unaccepted);
            cases.acceptedAfter = await dispatch('assigned', acceptedLate);
            cases.cancelled = await dispatch('cancelled', main);
            // Written straight as delivered, so nothing stamps its closing time.
            cases.undated = await dispatch('delivered', main);
            for (const id of Object.values(cases)) await promise(id);
            await h.db.query(`INSERT INTO dispatch_promise_events (dispatch_id, event_type, source, effective_at) VALUES ($1, 'cancelled', 'coordinator_cancellation', $2)`, [cases.cancelled, at('08:00')]);

            await manifest(main, zulema.id, [cases.onTime, cases.late, cases.deliveredLate, cases.moved, cases.heldBack, cases.cotejo, cases.cancelled, cases.undated].map((id) => [id!, 'planned']), at('07:00'));
            await accept(main, zulema.id, at('07:30'));
            // Before the promise expires one stop moves to another route and another is held back by the load check.
            await manifest(main, zulema.id, [[cases.onTime!, 'departing'], [cases.late!, 'departing'], [cases.deliveredLate!, 'departing'], [cases.heldBack!, 'excluded'], [cases.cotejo!, 'departing'], [cases.undated!, 'departing']], at('08:00'), 2, 'revised');
            await manifest(other, ana.id, [[cases.moved!, 'departing']], at('08:30'), 1, 'started');
            await accept(other, ana.id, at('07:45'));
            await h.db.query(
                `INSERT INTO dispatch_events (dispatch_id, event_type, actor_type, metadata, created_at) VALUES ($1, 'cotejo_failed', 'system', jsonb_build_object('routeBatchId', $2::int), $3)`,
                [cases.cotejo, main, at('07:20')],
            );
            await manifest(unaccepted, zulema.id, [[cases.notAccepted!, 'planned']], at('07:00'));
            await manifest(acceptedLate, zulema.id, [[cases.acceptedAfter!, 'planned']], at('07:00'));
            await accept(acceptedLate, zulema.id, at('11:30'));
        }, 60_000);

        it('cuenta una vez cada oportunidad ejecutable, con quien la tenía al vencer; sin confirmar no se le atribuye a nadie', async () => {
            const body = await report();
            expect(body).toMatchObject({ opportunities: 4, late: 3, attributable: 0, unattributed: 3, value: 0, notExecutable: 4, byCause: { unattributed: 3 } });
            const cases_ = (await get(`/reports/driver-delays/cases?${query}&limit=100`)).body.data as { dispatchId: number; driverId: number }[];
            expect(new Map(cases_.map((item) => [item.dispatchId, item.driverId]))).toEqual(new Map([
                [cases.late!, drivers[0]!.id], [cases.deliveredLate!, drivers[0]!.id], [cases.moved!, drivers[1]!.id],
            ]));
        });

        it('una entrega marcada como entregada sin hora de cierre no se juzga: queda aparte y no admite causa', async () => {
            const [{ closed_at: closedAt }] = await h.db.query(`SELECT closed_at FROM dispatches WHERE dispatch_id = $1`, [cases.undated]);
            expect(closedAt).toBeNull();
            expect(await report()).toMatchObject({ opportunities: 4, late: 3, withoutClosingTime: 1, notExecutable: 4 });
            const response = await confirm(cases.undated!, 'driver_controllable');
            expect([response.status, response.body.error]).toEqual([409, 'DELAY_CAUSE_NOT_APPLICABLE']);
        });

        // 2
        it('el historial de un despacho que no existe es 404; el de uno sin confirmaciones, una lista vacía', async () => {
            const missing = await get('/dispatches/2147483000/delay-causes');
            expect([missing.status, missing.body.error]).toEqual([404, 'DISPATCH_NOT_FOUND']);
            const empty = await get(`/dispatches/${cases.onTime}/delay-causes`);
            expect([empty.status, empty.body]).toEqual([200, { data: [] }]);
        });

        it('solo la causa confirmada bajo control del repartidor cuenta; cada cambio queda en el historial y auditado', async () => {
            const correlation = h.correlation();
            const first = await confirm(cases.late!, 'driver_controllable', 'coordinator', correlation);
            expect(first.status, JSON.stringify(first.body)).toBe(201);
            expect(first.body).toMatchObject({ driverId: drivers[0]!.id, cause: 'driver_controllable', confirmedByUserId: h.users.coordinator.id });
            expect((await confirm(cases.moved!, 'impossible_route', 'supervisor')).status).toBe(201);
            expect(await report()).toMatchObject({ opportunities: 4, attributable: 1, unattributed: 1, value: 25, byCause: { driver_controllable: 1, impossible_route: 1, unattributed: 1 } });

            expect((await confirm(cases.late!, 'unattributed', 'supervisor')).status).toBe(201);
            expect(await report()).toMatchObject({ attributable: 0, unattributed: 2, value: 0 });
            const history = (await get(`/dispatches/${cases.late}/delay-causes`)).body.data;
            expect(history.map((item: { cause: string }) => item.cause)).toEqual(['driver_controllable', 'unattributed']);
            expect((await confirm(cases.late!, 'driver_controllable')).status).toBe(201);
            await vi.waitFor(async () => {
                const rows = await h.db.query(`SELECT action, entity_id, result, metadata->>'cause' AS cause FROM admin_audit_events WHERE correlation_id = $1`, [correlation]);
                expect(rows).toEqual([{ action: 'delay_cause.confirmed', entity_id: String(cases.late), result: 'success', cause: 'driver_controllable' }]);
            });
        });

        it('la lista por repartidor va por nombre, no por la tasa, y la muestra chica no se califica', async () => {
            const list = (await get(`/reports/driver-delays/drivers?${query}`)).body;
            expect(list.data.map((row: { driverName: string }) => row.driverName)).toEqual([drivers[1]!.name, drivers[0]!.name]);
            expect(list.data[0]).toMatchObject({ opportunities: 1, late: 1, attributable: 0, value: 0 });
            expect(list.data[1]).toMatchObject({ opportunities: 3, late: 2, attributable: 1, value: 33.3 });
            expect(['informative', 'no_data']).toContain(list.data[0].evaluation.status);
            const filtered = (await get(`/reports/driver-delays/cases?${query}&driverId=${drivers[0]!.id}&cause=driver_controllable`)).body;
            expect(filtered.data.map((item: { dispatchId: number }) => item.dispatchId)).toEqual([cases.late]);
            expect((await report('&shift=afternoon'))).toMatchObject({ opportunities: 0, value: null, nd: 'no_opportunities' });
        });

        it('una entrega puntual o que nadie pudo ejecutar no admite causa, y una causa inválida o sin motivo tampoco', async () => {
            for (const id of [cases.onTime!, cases.notAccepted!, cases.cotejo!, cases.heldBack!, cases.cancelled!]) {
                const response = await confirm(id, 'driver_controllable');
                expect([id, response.status, response.body.error]).toEqual([id, 409, 'DELAY_CAUSE_NOT_APPLICABLE']);
            }
            expect((await confirm(2_147_483_000, 'force_majeure')).status).toBe(404);
            expect((await confirm(cases.late!, 'lazy')).status).toBe(400);
            expect((await post(`/dispatches/${cases.late}/delay-causes`, { cause: 'force_majeure', reason: '  ' })).status).toBe(400);
            await expect(h.db.query(`UPDATE dispatch_delay_causes SET cause = 'force_majeure' WHERE dispatch_id = $1`, [cases.late])).rejects.toThrow(/append-only/);
        });

        it('el repartidor no ve ni cambia el detalle', async () => {
            for (const path of [`/reports/driver-delays?${query}`, `/reports/driver-delays/drivers?${query}`, `/reports/driver-delays/cases?${query}`, `/dispatches/${cases.late}/delay-causes`]) {
                expect((await http().get(url(path))).status, path).toBe(401);
                expect((await get(path, 'driver')).status, path).toBe(403);
            }
            expect((await confirm(cases.late!, 'force_majeure', 'driver')).status).toBe(403);
        });
    });
});
