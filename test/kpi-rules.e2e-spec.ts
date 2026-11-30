// ST-388.2 (ES-388): rules of the seven KPIs, their semantic status, who may edit them and their extra alert, against the real
// AppModule and database (the tables of ST-388.1 and migration 041). Three things are checked on purpose with the real thing: the
// permission matrix by role (and by granted indicator), the history (a past date keeps the rule that applied then) and the alert
// of N events in M days through the real SQL counters. Everything it creates is deleted in afterAll.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KpiEventAlertsService } from '../src/app/kpi-rules/services/kpi-event-alerts.service.js';
import { todayInOperatingTimeZone } from '../src/modules/dispatch/dispatches/utils/operating-date.util.js';
import { AuditE2eHarness, type AuditRoleKey } from './helpers/audit-e2e.harness.js';
import { TrackedFixtures } from './helpers/tracked-dispatch.fixtures.js';

const HIGHER = 'delivery_promise_compliance'; // percent, higher is better
const LOWER = 'execution_incident_rate'; // percent, lower is better
const OTHER = 'route_cutoff_coverage'; // percent, higher is better: the indicator of the grants and the retirement
const SEVEN = [
    'delivery_promise_compliance', 'route_cutoff_coverage', 'execution_incident_rate', 'vehicle_breakdown_rate',
    'driver_attributable_delay_rate', 'pickup_appointment_compliance', 'rma_receipt_median_days',
];

const addDays = (day: string, days: number) => {
    const [year, month, date] = day.split('-').map(Number) as [number, number, number];
    return new Date(Date.UTC(year, month - 1, date + days)).toISOString().slice(0, 10);
};

describe('KPI rules (ST-388.2)', () => {
    const h = new AuditE2eHarness('kpi-rules');
    const tag = Date.now().toString(36).toUpperCase();
    const fx = () => new TrackedFixtures(h.db, tag);
    let fixtures: TrackedFixtures;
    const startedAt = new Date();
    const today = todayInOperatingTimeZone();
    const tomorrow = addDays(today, 1);
    const yesterday = addDays(today, -1);
    let zone: number;
    let otherZone: number;
    let kpiIds: Record<string, number>;
    const ids: Record<string, number> = {};

    const send = async (method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, role: AuditRoleKey | null, body?: object) =>
        await h.call(method, path, role ? h.users[role].token : null, body).response;
    const body = (overrides: object = {}) => ({ targetValue: 90, criticalValue: 80, minSample: 10, evaluationWindowDays: 30, changeReason: 'Línea base aprobada', validFrom: today, ...overrides });
    const versionsOf = async (code: string, zoneId: number | null = null) =>
        await h.db.query(
            `SELECT v.*, to_char(v.valid_from, 'YYYY-MM-DD') AS valid_from_text, to_char(v.valid_to, 'YYYY-MM-DD') AS valid_to_text FROM kpi_rule_versions v JOIN kpis k ON k.kpi_id = v.kpi_id WHERE k.code = $1 AND v.delivery_zone_id IS NOT DISTINCT FROM $2::int ORDER BY v.kpi_rule_version_id`,
            [code, zoneId],
        );
    const evaluate = async (code: string, query: Record<string, string | number>, role: AuditRoleKey = 'admin') => {
        const qs = new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)])).toString();
        return await send('get', `/kpi-rules/${code}/evaluate?${qs}`, role);
    };

    beforeAll(async () => {
        await h.start(['admin', 'coordinator', 'supervisor', 'driver']);
        fixtures = fx();
        zone = await fixtures.createZone('A');
        otherZone = await fixtures.createZone('B');
        kpiIds = Object.fromEntries((await h.db.query('SELECT code, kpi_id FROM kpis')).map((row: { code: string; kpi_id: number }) => [row.code, row.kpi_id]));
    }, 60_000);

    afterAll(async () => {
        if (h.db?.isInitialized) {
            const users = Object.values(h.users).map((user) => user.id);
            await h.db.transaction(async (manager) => {
                await manager.query(`SET LOCAL app.allow_event_purge = 'on'`);
                await manager.query(`DELETE FROM operational_alerts WHERE kind = 'kpi_event_count' AND created_at >= $1`, [new Date(startedAt.getTime() - 60_000)]);
                await manager.query(`DELETE FROM kpi_rule_versions WHERE created_by = ANY($1::int[])`, [users]);
                await manager.query(`DELETE FROM kpi_rule_editors WHERE granted_by = ANY($1::int[]) OR user_id = ANY($1::int[])`, [users]);
            });
            if (fixtures) await fixtures.cleanup();
        }
        await h.close();
    });

    describe('access and catalog', () => {
        it('needs a token on every endpoint', async () => {
            for (const [method, path] of [['get', '/kpi-rules'], ['get', `/kpi-rules/${HIGHER}/history`], ['get', `/kpi-rules/${HIGHER}/evaluate?sample=1`], ['post', `/kpi-rules/${HIGHER}/versions`],
                ['post', `/kpi-rules/${HIGHER}/retire`], ['get', '/kpi-rules/editors'], ['post', '/kpi-rules/editors'], ['get', '/kpi-rules/my-permissions']] as const) {
                expect((await send(method, path, null, method === 'post' ? {} : undefined)).status, `${method} ${path}`).toBe(401);
            }
        });

        it.each(['admin', 'coordinator', 'supervisor'] as const)('%s lists the seven indicators with their fixed direction and unit', async (role) => {
            const response = await send('get', '/kpi-rules', role);
            expect(response.status).toBe(200);
            expect(response.body.day).toBe(today);
            expect(response.body.items.map((item: { code: string }) => item.code)).toEqual(SEVEN);
            expect(response.body.items.find((item: { code: string }) => item.code === HIGHER)).toMatchObject({ betterDirection: 'higher', unit: 'percent', rule: null });
            expect(response.body.items.find((item: { code: string }) => item.code === LOWER)).toMatchObject({ betterDirection: 'lower', unit: 'percent' });
            expect(response.body.items.find((item: { code: string }) => item.code === 'vehicle_breakdown_rate')).toMatchObject({ betterDirection: 'lower', unit: 'per_100_vehicle_days' });
        });

        it('the driver cannot read the rules', async () => {
            for (const path of ['/kpi-rules', `/kpi-rules/${HIGHER}/history`, '/kpi-rules/my-permissions']) {
                const response = await send('get', path, 'driver');
                expect(response.status, path).toBe(403);
                expect(response.body.error).toBe('INSUFFICIENT_PERMISSIONS');
            }
        });

        it('an empty value is no value: it is «Sin datos», never a 0 judged as critical', async () => {
            const response = await send('get', `/kpi-rules/${HIGHER}/evaluate?value=&sample=`, 'admin');
            expect(response.status, JSON.stringify(response.body)).toBe(200);
            expect(response.body).toMatchObject({ value: null, sample: 0 });
            expect(response.body.status).not.toBe('critical');
        });

        it('a code that does not exist is 404', async () => {
            expect((await send('get', '/kpi-rules/nope/history', 'admin')).body.error).toBe('KPI_NOT_FOUND');
            expect((await evaluate('nope', { sample: 1 })).status).toBe(404);
        });
    });

    describe('there is no rule yet: no target is made up', () => {
        it('every indicator is only informative, whatever its value', async () => {
            const response = await evaluate(HIGHER, { value: 99, sample: 500 });
            expect(response.status).toBe(200);
            expect(response.body).toMatchObject({ status: 'informative', label: 'Informativo', reason: 'no_rule', ruleVersionId: null, rule: null, betterDirection: 'higher' });
        });
    });

    describe('invalid rules are rejected and nothing is stored', () => {
        const cases: Array<[string, object, number, string | null]> = [
            ['critical limit above the target of an indicator that improves upward', body({ targetValue: 80, criticalValue: 90 }), 400, 'INVALID_KPI_RULE_LIMITS'],
            ['a percentage above 100', body({ targetValue: 120, criticalValue: 80 }), 400, 'INVALID_KPI_RULE_LIMITS'],
            ['half of the extra alert', body({ alertCountThreshold: 3 }), 400, 'INVALID_KPI_RULE_ALERT'],
            ['a zone exception without justification', body({ deliveryZoneId: 1 }), 400, 'INVALID_KPI_RULE_SCOPE'],
            ['a justification on the global rule', body({ exceptionJustification: 'algo' }), 400, 'INVALID_KPI_RULE_SCOPE'],
            ['a rule that starts in the past', body({ validFrom: yesterday }), 400, 'INVALID_KPI_RULE_DATE'],
            ['a blank reason', body({ changeReason: '   ' }), 400, null],
            ['more than two decimals', body({ targetValue: 90.123 }), 400, null],
            ['a sample below 1', body({ minSample: 0 }), 400, null],
            ['a field that is not editable (direction)', body({ betterDirection: 'lower' }), 400, null],
            ['a field that is not editable (formula)', body({ formula: 'x / y' }), 400, null],
            ['a field that is not editable (unit)', body({ unit: 'days' }), 400, null],
        ];

        it.each(cases)('%s → %i', async (_name, payload, status, code) => {
            const before = (await versionsOf(HIGHER)).length;
            const response = await send('post', `/kpi-rules/${HIGHER}/versions`, 'admin', payload);
            expect(response.status, JSON.stringify(response.body)).toBe(status);
            if (code) expect(response.body.error).toBe(code);
            expect((await versionsOf(HIGHER)).length).toBe(before);
        });

        it('a critical limit below the target is invalid for an indicator that improves downward', async () => {
            const response = await send('post', `/kpi-rules/${LOWER}/versions`, 'admin', body({ targetValue: 10, criticalValue: 5 }));
            expect(response.status).toBe(400);
            expect(response.body.error).toBe('INVALID_KPI_RULE_LIMITS');
        });

        it('a zone that was deleted is not a zone, and an extra alert in a zone is refused where the events have no zone', async () => {
            const [{ delivery_zone_id: gone }] = await h.db.query(`INSERT INTO delivery_zones (code, name, estimated_time_min, deleted_at) VALUES ($1, $2, 30, NOW()) RETURNING delivery_zone_id`, [`D${tag.slice(-8)}`, `Zona borrada ${tag}`]);
            try {
                expect((await send('post', `/kpi-rules/${HIGHER}/versions`, 'admin', body({ deliveryZoneId: gone, exceptionJustification: 'x' }))).body.error).toBe('DELIVERY_ZONE_NOT_FOUND');
            } finally {
                await h.db.query('DELETE FROM delivery_zones WHERE delivery_zone_id = $1', [gone]);
            }
            const refused = await send('post', '/kpi-rules/pickup_appointment_compliance/versions', 'admin', body({ deliveryZoneId: zone, exceptionJustification: 'Zona rural', alertCountThreshold: 2, alertWindowDays: 7 }));
            expect(refused.status, JSON.stringify(refused.body)).toBe(400);
            expect(refused.body.error).toBe('INVALID_KPI_RULE_ALERT');
            expect(await versionsOf('pickup_appointment_compliance', zone)).toHaveLength(0);
        });

        it('a zone that does not exist is 404 and an indicator that does not exist is 404', async () => {
            expect((await send('post', `/kpi-rules/${HIGHER}/versions`, 'admin', body({ deliveryZoneId: 2147483000, exceptionJustification: 'x' }))).body.error).toBe('DELIVERY_ZONE_NOT_FOUND');
            expect((await send('post', '/kpi-rules/nope/versions', 'admin', body())).body.error).toBe('KPI_NOT_FOUND');
        });

        it('the database refuses what the API let through (a race): the trigger and the checks stay in force', async () => {
            await expect(h.db.query(
                `INSERT INTO kpi_rule_versions (kpi_id, created_by, target_value, critical_value, min_sample, evaluation_window_days, change_reason, valid_from) VALUES ($1, $2, 150, 80, 10, 30, 'x', $3::date)`,
                [kpiIds[HIGHER], h.users.admin.id, today],
            )).rejects.toThrow(/percentage cannot exceed 100/);
        });
    });

    describe('setting rules and their semantic status', () => {
        it('the administrator sets a global rule: version, author and reason are stored', async () => {
            const response = await send('post', `/kpi-rules/${HIGHER}/versions`, 'admin', body());
            expect(response.status, JSON.stringify(response.body)).toBe(201);
            expect(response.body).toMatchObject({ deliveryZoneId: null, targetValue: 90, criticalValue: 80, minSample: 10, evaluationWindowDays: 30, alertCountThreshold: null, validFrom: today, validTo: null, changeReason: 'Línea base aprobada' });
            ids.higherV1 = response.body.ruleVersionId;
            const [row] = await versionsOf(HIGHER);
            expect(row).toMatchObject({ kpi_rule_version_id: ids.higherV1, created_by: h.users.admin.id, previous_version_id: null, valid_to: null });
        });

        it('judges an indicator that improves upward: on target from the target, critical below the critical limit', async () => {
            const expected: Array<[number, number, string, string]> = [[95, 40, 'on_target', 'En meta'], [90, 40, 'on_target', 'En meta'], [85, 40, 'warning', 'Alerta'], [80, 40, 'warning', 'Alerta'], [79.9, 40, 'critical', 'Crítico']];
            for (const [value, sample, status, label] of expected) {
                const response = await evaluate(HIGHER, { value, sample });
                expect(response.body, `${value}`).toMatchObject({ status, label, reason: null, ruleVersionId: ids.higherV1 });
            }
        });

        it('a sample below the minimum, a missing value and an unavailable indicator are «Sin datos», each with its cause', async () => {
            expect((await evaluate(HIGHER, { value: 99, sample: 9 })).body).toMatchObject({ status: 'no_data', label: 'Sin datos', reason: 'sample_below_minimum', ruleVersionId: ids.higherV1 });
            expect((await evaluate(HIGHER, { value: 99, sample: 10 })).body.status).toBe('on_target');
            expect((await evaluate(HIGHER, { sample: 0 })).body).toMatchObject({ status: 'no_data', reason: 'no_cases' });
            expect((await evaluate(HIGHER, { sample: 40 })).body).toMatchObject({ status: 'no_data', reason: 'value_unavailable' });
            expect((await evaluate(HIGHER, { sample: 40, unavailableReason: 'attempt_coverage_incomplete' })).body).toMatchObject({ status: 'no_data', reason: 'value_unavailable', detail: 'attempt_coverage_incomplete' });
        });

        it('judges an indicator that improves downward the other way round', async () => {
            const created = await send('post', `/kpi-rules/${LOWER}/versions`, 'admin', body({ targetValue: 5, criticalValue: 10, minSample: 20 }));
            expect(created.status, JSON.stringify(created.body)).toBe(201);
            ids.lowerV1 = created.body.ruleVersionId;
            for (const [value, status] of [[0, 'on_target'], [5, 'on_target'], [5.1, 'warning'], [10, 'warning'], [10.1, 'critical']] as const) {
                expect((await evaluate(LOWER, { value, sample: 30 })).body.status, `${value}`).toBe(status);
            }
            expect((await evaluate(LOWER, { value: 50, sample: 19 })).body.status).toBe('no_data');
        });

        it('an indicator with no rule stays informative while others have one', async () => {
            expect((await evaluate(OTHER, { value: 10, sample: 100 })).body).toMatchObject({ status: 'informative', ruleVersionId: null });
        });

        it('the exception of a zone wins over the global rule in that zone only, and needs a justification', async () => {
            const created = await send('post', `/kpi-rules/${HIGHER}/versions`, 'admin', body({ deliveryZoneId: zone, exceptionJustification: 'Rutas largas por la zona rural', targetValue: 70, criticalValue: 50, changeReason: 'Excepción de zona' }));
            expect(created.status, JSON.stringify(created.body)).toBe(201);
            ids.higherZone = created.body.ruleVersionId;
            expect(created.body).toMatchObject({ deliveryZoneId: zone, exceptionJustification: 'Rutas largas por la zona rural' });
            expect((await evaluate(HIGHER, { value: 75, sample: 40, zoneId: zone })).body).toMatchObject({ status: 'on_target', ruleVersionId: ids.higherZone });
            expect((await evaluate(HIGHER, { value: 75, sample: 40, zoneId: otherZone })).body).toMatchObject({ status: 'critical', ruleVersionId: ids.higherV1 });
            expect((await evaluate(HIGHER, { value: 75, sample: 40 })).body).toMatchObject({ status: 'critical', ruleVersionId: ids.higherV1 });
        });

        it('GET /kpi-rules shows the rule in force of each indicator for a zone', async () => {
            const global = (await send('get', '/kpi-rules', 'supervisor')).body.items.find((item: { code: string }) => item.code === HIGHER);
            const zoned = (await send('get', `/kpi-rules?zoneId=${zone}`, 'supervisor')).body.items.find((item: { code: string }) => item.code === HIGHER);
            expect(global.rule.ruleVersionId).toBe(ids.higherV1);
            expect(zoned.rule.ruleVersionId).toBe(ids.higherZone);
        });

        it('API and database give the same version for the same day', async () => {
            const [row] = await h.db.query(`SELECT kpi_rule_version_id FROM kpi_rule_in_force($1, NULL, $2::date)`, [HIGHER, today]);
            expect((await evaluate(HIGHER, { value: 95, sample: 40, date: today })).body.ruleVersionId).toBe(row.kpi_rule_version_id);
        });
    });

    describe('history: the validity does not repaint the past', () => {
        it('a new version starting tomorrow closes the open one tomorrow, with author, reason and link to the previous', async () => {
            const created = await send('post', `/kpi-rules/${HIGHER}/versions`, 'admin', body({ targetValue: 92, criticalValue: 82, validFrom: tomorrow, changeReason: 'Subimos la meta tras la línea base' }));
            expect(created.status, JSON.stringify(created.body)).toBe(201);
            ids.higherV2 = created.body.ruleVersionId;
            const [v1, v2] = await versionsOf(HIGHER);
            expect(v1).toMatchObject({ kpi_rule_version_id: ids.higherV1, closed_by: h.users.admin.id, close_reason: 'Subimos la meta tras la línea base' });
            expect(v1.valid_to_text).toBe(tomorrow);
            expect(v2).toMatchObject({ kpi_rule_version_id: ids.higherV2, previous_version_id: ids.higherV1, valid_to: null });
        });

        it('today still uses the old rule, tomorrow the new one, and yesterday has none (it was never colored)', async () => {
            expect((await evaluate(HIGHER, { value: 91, sample: 40, date: today })).body).toMatchObject({ status: 'on_target', ruleVersionId: ids.higherV1, day: today });
            expect((await evaluate(HIGHER, { value: 91, sample: 40, date: tomorrow })).body).toMatchObject({ status: 'warning', ruleVersionId: ids.higherV2 });
            expect((await evaluate(HIGHER, { value: 91, sample: 40, date: yesterday })).body).toMatchObject({ status: 'informative', ruleVersionId: null });
            expect((await evaluate(HIGHER, { value: 85, sample: 40, date: tomorrow })).body.status).toBe('warning');
            expect((await evaluate(HIGHER, { value: 81, sample: 40, date: tomorrow })).body.status).toBe('critical');
            expect((await evaluate(HIGHER, { value: 81, sample: 40, date: today })).body.status).toBe('warning');
        });

        it('a version replaced before its first day stays in the history with an empty range and never applies', async () => {
            const created = await send('post', `/kpi-rules/${HIGHER}/versions`, 'admin', body({ targetValue: 95, criticalValue: 85, validFrom: tomorrow, changeReason: 'Corrección antes de que rija' }));
            expect(created.status, JSON.stringify(created.body)).toBe(201);
            ids.higherV3 = created.body.ruleVersionId;
            const [, v2] = await versionsOf(HIGHER);
            expect(v2.kpi_rule_version_id).toBe(ids.higherV2);
            expect(v2.valid_to_text).toBe(v2.valid_from_text);
            expect((await evaluate(HIGHER, { value: 93, sample: 40, date: tomorrow })).body).toMatchObject({ status: 'warning', ruleVersionId: ids.higherV3 });
        });

        it('the history lists every version newest first with actor, reason, date and previous rule', async () => {
            const response = await send('get', `/kpi-rules/${HIGHER}/history`, 'supervisor');
            expect(response.status).toBe(200);
            const global = response.body.entries.filter((entry: { rule: { deliveryZoneId: number | null } }) => entry.rule.deliveryZoneId === null);
            expect(global.map((entry: { rule: { ruleVersionId: number } }) => entry.rule.ruleVersionId)).toEqual([ids.higherV3, ids.higherV2, ids.higherV1]);
            const [v3, v2, v1] = global;
            expect(v3).toMatchObject({ previousVersionId: ids.higherV2, previous: { ruleVersionId: ids.higherV2, targetValue: 92 }, createdBy: { id: h.users.admin.id, username: h.users.admin.username }, closedBy: null, closeReason: null });
            expect(v2).toMatchObject({ previousVersionId: ids.higherV1, closeReason: 'Corrección antes de que rija', rule: { validFrom: tomorrow, validTo: tomorrow } });
            expect(v1).toMatchObject({ previousVersionId: null, previous: null, closeReason: 'Subimos la meta tras la línea base', closedBy: { id: h.users.admin.id } });
            expect(typeof v3.createdAt).toBe('string');
        });

        it('narrows the history to the exception of one zone', async () => {
            const response = await send('get', `/kpi-rules/${HIGHER}/history?zoneId=${zone}`, 'admin');
            expect(response.body.entries.map((entry: { rule: { ruleVersionId: number } }) => entry.rule.ruleVersionId)).toEqual([ids.higherZone]);
        });

        it('a version cannot start before the open one', async () => {
            const response = await send('post', `/kpi-rules/${HIGHER}/versions`, 'admin', body({ validFrom: today }));
            expect(response.status).toBe(400);
            expect(response.body.error).toBe('INVALID_KPI_RULE_DATE');
        });
    });

    describe('who may edit', () => {
        it('without a permission, a coordinator and a supervisor get 403 KPI_RULE_EDIT_NOT_ALLOWED and nothing is stored', async () => {
            for (const role of ['coordinator', 'supervisor'] as const) {
                const response = await send('post', `/kpi-rules/${OTHER}/versions`, role, body());
                expect(response.status, role).toBe(403);
                expect(response.body.error).toBe('KPI_RULE_EDIT_NOT_ALLOWED');
            }
            expect(await versionsOf(OTHER)).toHaveLength(0);
        });

        it('the permission is checked before the meaning of the request: a non-admin cannot probe indicators, zones or limits', async () => {
            expect((await send('post', '/kpi-rules/nope/versions', 'coordinator', body())).body.error).toBe('KPI_RULE_EDIT_NOT_ALLOWED');
            expect((await send('post', `/kpi-rules/${OTHER}/versions`, 'coordinator', body({ targetValue: 10, criticalValue: 90 }))).body.error).toBe('KPI_RULE_EDIT_NOT_ALLOWED');
            expect((await send('post', `/kpi-rules/${OTHER}/versions`, 'coordinator', body({ deliveryZoneId: 2147483000, exceptionJustification: 'x' }))).body.error).toBe('KPI_RULE_EDIT_NOT_ALLOWED');
        });

        it('the driver is 403 INSUFFICIENT_PERMISSIONS, before any other check', async () => {
            const response = await send('post', `/kpi-rules/${OTHER}/versions`, 'driver', body());
            expect(response.status).toBe(403);
            expect(response.body.error).toBe('INSUFFICIENT_PERMISSIONS');
        });

        it('only the administrator manages the permissions', async () => {
            for (const role of ['coordinator', 'supervisor', 'driver'] as const) {
                expect((await send('get', '/kpi-rules/editors', role)).status, `list ${role}`).toBe(403);
                expect((await send('post', '/kpi-rules/editors', role, { kpiCode: OTHER, userId: h.users.coordinator.id, reason: 'x' })).status, `grant ${role}`).toBe(403);
            }
            expect((await send('get', '/kpi-rules/editors', 'admin')).status).toBe(200);
        });

        it('the administrator grants a coordinator the permission of one indicator, with reason and author', async () => {
            const response = await send('post', '/kpi-rules/editors', 'admin', { kpiCode: OTHER, userId: h.users.coordinator.id, reason: 'Responsable de la cobertura de rutas' });
            expect(response.status, JSON.stringify(response.body)).toBe(201);
            expect(response.body).toMatchObject({ kpiCode: OTHER, user: { id: h.users.coordinator.id }, role: 'coordinator', grantedBy: { id: h.users.admin.id }, grantReason: 'Responsable de la cobertura de rutas', revokedAt: null });
            ids.editor = response.body.id;
            const [row] = await h.db.query('SELECT * FROM kpi_rule_editors WHERE kpi_rule_editor_id = $1', [ids.editor]);
            expect(row).toMatchObject({ user_id: h.users.coordinator.id, granted_by: h.users.admin.id, revoked_at: null });
        });

        it('cannot grant twice, to an administrator, a driver or a user that does not exist, nor for an unknown indicator', async () => {
            expect((await send('post', '/kpi-rules/editors', 'admin', { kpiCode: OTHER, userId: h.users.coordinator.id, reason: 'otra vez' })).body.error).toBe('KPI_RULE_EDITOR_ALREADY_EXISTS');
            for (const userId of [h.users.admin.id, h.users.driver.id, 2147483000]) {
                const response = await send('post', '/kpi-rules/editors', 'admin', { kpiCode: OTHER, userId, reason: 'x' });
                expect(response.status, `${userId}`).toBe(400);
                expect(response.body.error).toBe('INVALID_KPI_RULE_EDITOR');
            }
            expect((await send('post', '/kpi-rules/editors', 'admin', { kpiCode: 'nope', userId: h.users.supervisor.id, reason: 'x' })).body.error).toBe('KPI_NOT_FOUND');
        });

        it('the coordinator can now edit that indicator and only that one, and the supervisor still cannot', async () => {
            const own = await send('post', `/kpi-rules/${OTHER}/versions`, 'coordinator', body({ targetValue: 85, criticalValue: 70, changeReason: 'Meta propuesta por el coordinador' }));
            expect(own.status, JSON.stringify(own.body)).toBe(201);
            ids.otherV1 = own.body.ruleVersionId;
            expect((await versionsOf(OTHER))[0]).toMatchObject({ created_by: h.users.coordinator.id });
            expect((await send('post', `/kpi-rules/${LOWER}/versions`, 'coordinator', body({ targetValue: 5, criticalValue: 10 }))).body.error).toBe('KPI_RULE_EDIT_NOT_ALLOWED');
            expect((await send('post', `/kpi-rules/${OTHER}/versions`, 'supervisor', body())).body.error).toBe('KPI_RULE_EDIT_NOT_ALLOWED');
        });

        it('tells each user what they may edit', async () => {
            expect((await send('get', '/kpi-rules/my-permissions', 'admin')).body).toEqual({ canEditAll: true, kpiCodes: [] });
            expect((await send('get', '/kpi-rules/my-permissions', 'coordinator')).body).toEqual({ canEditAll: false, kpiCodes: [OTHER] });
            expect((await send('get', '/kpi-rules/my-permissions', 'supervisor')).body).toEqual({ canEditAll: false, kpiCodes: [] });
        });

        it('granting does not touch the permissions over settings (ES-67 and ES-310 are kept)', async () => {
            expect((await send('get', '/settings/alert-thresholds', 'supervisor')).status).toBe(200);
            expect((await send('get', '/settings/alert-thresholds', 'coordinator')).status).toBe(200);
            expect((await send('put', '/settings/alert-thresholds', 'coordinator', { slaAlertMinOnTimePct: 90, gpsStaleAlertMinutes: 5, driverIncidentAlertPerDay: 3 })).status).toBe(403);
            expect((await send('put', '/settings/password_min_length', 'coordinator', { value: '10' })).status).toBe(403);
        });

        it('lists the permission in force, and the revoked ones only when asked', async () => {
            const inForce = await send('get', `/kpi-rules/editors?kpiCode=${OTHER}`, 'admin');
            expect(inForce.body.map((row: { id: number }) => row.id)).toEqual([ids.editor]);
            expect((await send('get', `/kpi-rules/editors?userId=${h.users.coordinator.id}`, 'admin')).body).toHaveLength(1);
        });

        it('the administrator revokes it with a reason: it is kept in the history, and the coordinator loses the access at once', async () => {
            const response = await send('post', `/kpi-rules/editors/${ids.editor}/revoke`, 'admin', { reason: 'Cambio de responsable' });
            expect(response.status, JSON.stringify(response.body)).toBe(200);
            expect(response.body).toMatchObject({ id: ids.editor, revokedBy: { id: h.users.admin.id }, revokeReason: 'Cambio de responsable' });
            expect(response.body.revokedAt).toEqual(expect.any(String));
            expect((await send('post', `/kpi-rules/${OTHER}/versions`, 'coordinator', body())).body.error).toBe('KPI_RULE_EDIT_NOT_ALLOWED');
            expect((await send('get', '/kpi-rules/my-permissions', 'coordinator')).body.kpiCodes).toEqual([]);
            expect((await send('get', `/kpi-rules/editors?kpiCode=${OTHER}`, 'admin')).body).toEqual([]);
            expect((await send('get', `/kpi-rules/editors?kpiCode=${OTHER}&includeRevoked=true`, 'admin')).body.map((row: { id: number }) => row.id)).toEqual([ids.editor]);
            const [row] = await h.db.query('SELECT revoked_at FROM kpi_rule_editors WHERE kpi_rule_editor_id = $1', [ids.editor]);
            expect(row.revoked_at).not.toBeNull();
        });

        it('cannot revoke twice or something that does not exist, and the rule the coordinator set stays', async () => {
            expect((await send('post', `/kpi-rules/editors/${ids.editor}/revoke`, 'admin', { reason: 'otra vez' })).body.error).toBe('KPI_RULE_EDITOR_ALREADY_REVOKED');
            expect((await send('post', '/kpi-rules/editors/2147483000/revoke', 'admin', { reason: 'x' })).body.error).toBe('KPI_RULE_EDITOR_NOT_FOUND');
            expect((await send('post', `/kpi-rules/editors/${ids.editor}/revoke`, 'coordinator', { reason: 'x' })).status).toBe(403);
            expect((await versionsOf(OTHER))[0]).toMatchObject({ kpi_rule_version_id: ids.otherV1, valid_to: null });
        });

        it('a granted permission can be granted again after it was revoked', async () => {
            const again = await send('post', '/kpi-rules/editors', 'admin', { kpiCode: OTHER, userId: h.users.coordinator.id, reason: 'Vuelve a ser el responsable' });
            expect(again.status, JSON.stringify(again.body)).toBe(201);
            expect(again.body.id).not.toBe(ids.editor);
            ids.editor2 = again.body.id;
        });
    });

    describe('retiring a rule', () => {
        it('the coordinator with the permission retires the open rule from tomorrow: today keeps it, tomorrow is informative', async () => {
            const response = await send('post', `/kpi-rules/${OTHER}/retire`, 'coordinator', { validTo: tomorrow, reason: 'Se revisa la meta tras la línea base' });
            expect(response.status, JSON.stringify(response.body)).toBe(200);
            expect(response.body).toEqual({ code: OTHER, deliveryZoneId: null, ruleVersionId: ids.otherV1, validTo: tomorrow });
            expect((await evaluate(OTHER, { value: 50, sample: 40, date: today })).body).toMatchObject({ status: 'critical', ruleVersionId: ids.otherV1 });
            expect((await evaluate(OTHER, { value: 50, sample: 40, date: tomorrow })).body).toMatchObject({ status: 'informative', ruleVersionId: null });
            const [row] = await versionsOf(OTHER);
            expect(row).toMatchObject({ closed_by: h.users.coordinator.id, close_reason: 'Se revisa la meta tras la línea base' });
        });

        it('there is nothing open to retire any more, and a retirement cannot be in the past', async () => {
            const again = await send('post', `/kpi-rules/${OTHER}/retire`, 'admin', { validTo: tomorrow, reason: 'otra vez' });
            expect(again.status).toBe(404);
            expect(again.body.error).toBe('KPI_RULE_NOT_FOUND');
            const past = await send('post', `/kpi-rules/${HIGHER}/retire`, 'admin', { validTo: yesterday, reason: 'x' });
            expect(past.status).toBe(400);
            expect(past.body.error).toBe('INVALID_KPI_RULE_DATE');
        });

        it('a retirement cannot be requested without permission or without a reason', async () => {
            expect((await send('post', `/kpi-rules/${LOWER}/retire`, 'supervisor', { validTo: tomorrow, reason: 'x' })).body.error).toBe('KPI_RULE_EDIT_NOT_ALLOWED');
            expect((await send('post', `/kpi-rules/${LOWER}/retire`, 'admin', { validTo: tomorrow, reason: '  ' })).status).toBe(400);
        });

        it('after the retirement a new version can be set again and it remembers the one before', async () => {
            const created = await send('post', `/kpi-rules/${OTHER}/versions`, 'admin', body({ validFrom: tomorrow, changeReason: 'Nueva meta aprobada' }));
            expect(created.status, JSON.stringify(created.body)).toBe(201);
            const rows = await versionsOf(OTHER);
            expect(rows).toHaveLength(2);
            expect(rows[1]).toMatchObject({ previous_version_id: ids.otherV1, valid_to: null });
        });
    });

    describe('two writers at once', () => {
        it('end with exactly one open version of the indicator and no server error', async () => {
            const responses = await Promise.all([85, 86, 87, 88].map((target, index) =>
                send('post', `/kpi-rules/${LOWER}/versions`, 'admin', body({ targetValue: target - 80, criticalValue: target - 70, minSample: 20 + index, changeReason: `Concurrente ${index}` }))));
            expect(responses.map((response) => response.status)).toEqual([201, 201, 201, 201]);
            const rows = await versionsOf(LOWER);
            expect(rows.filter((row: { valid_to: unknown }) => row.valid_to === null)).toHaveLength(1);
            expect(rows).toHaveLength(5);
        });
    });

    describe('audit trail of the sensitive handlers (RF-A35)', () => {
        it('records a new version with the code as entity and the values, and the author as actor', async () => {
            const { correlationId, response } = h.call('post', `/kpi-rules/${OTHER}/versions`, h.users.admin.token, body({ validFrom: addDays(today, 10), changeReason: 'Auditoría de la regla' }));
            expect((await response).status).toBe(201);
            expect(await h.eventsOf(correlationId)).toEqual([expect.objectContaining({
                actor_user_id: h.users.admin.id, actor_role: 'admin', action: 'kpi_rule.changed', entity_type: 'kpi_rule', entity_id: OTHER, result: 'success', status_code: 201,
                metadata: expect.objectContaining({ operation: 'version', targetValue: 90, criticalValue: 80, minSample: 10, validFrom: addDays(today, 10), changeReason: 'Auditoría de la regla' }),
            })]);
        });

        it('records the denial of a coordinator without permission, and a rejected rule as failed', async () => {
            const denied = h.call('post', `/kpi-rules/${LOWER}/versions`, h.users.supervisor.token, body());
            expect((await denied.response).status).toBe(403);
            expect(await h.eventsOf(denied.correlationId)).toEqual([expect.objectContaining({ action: 'kpi_rule.changed', entity_id: LOWER, result: 'denied', status_code: 403, actor_role: 'supervisor' })]);
            const failed = h.call('post', `/kpi-rules/${LOWER}/versions`, h.users.admin.token, body({ targetValue: 5, criticalValue: 2 }));
            expect((await failed.response).status).toBe(400);
            expect(await h.eventsOf(failed.correlationId)).toEqual([expect.objectContaining({ action: 'kpi_rule.changed', result: 'failed', status_code: 400 })]);
        });

        it('records a retirement, a grant (entity = the permission) and a revocation', async () => {
            const retire = h.call('post', `/kpi-rules/${OTHER}/retire`, h.users.admin.token, { validTo: addDays(today, 10), reason: 'Retiro de prueba' });
            expect((await retire.response).status).toBe(200);
            expect(await h.eventsOf(retire.correlationId)).toEqual([expect.objectContaining({ action: 'kpi_rule.changed', entity_id: OTHER, result: 'success', metadata: expect.objectContaining({ operation: 'retire', reason: 'Retiro de prueba' }) })]);

            const grant = h.call('post', '/kpi-rules/editors', h.users.admin.token, { kpiCode: LOWER, userId: h.users.supervisor.id, reason: 'Responsable de incidencias' });
            const granted = await grant.response;
            expect(granted.status).toBe(201);
            expect(await h.eventsOf(grant.correlationId)).toEqual([expect.objectContaining({
                action: 'kpi_rule_editor.changed', entity_type: 'kpi_rule_editor', entity_id: String(granted.body.id), result: 'success', status_code: 201,
                metadata: expect.objectContaining({ operation: 'grant', kpiCode: LOWER, userId: h.users.supervisor.id }),
            })]);

            const revoke = h.call('post', `/kpi-rules/editors/${granted.body.id}/revoke`, h.users.admin.token, { reason: 'Prueba terminada' });
            expect((await revoke.response).status).toBe(200);
            expect(await h.eventsOf(revoke.correlationId)).toEqual([expect.objectContaining({ action: 'kpi_rule_editor.changed', entity_id: String(granted.body.id), metadata: expect.objectContaining({ operation: 'revoke' }) })]);

            const denied = h.call('post', '/kpi-rules/editors', h.users.coordinator.token, { kpiCode: LOWER, userId: h.users.coordinator.id, reason: 'x' });
            expect((await denied.response).status).toBe(403);
            expect(await h.eventsOf(denied.correlationId)).toEqual([expect.objectContaining({ action: 'kpi_rule_editor.changed', result: 'denied' })]);
        });
    });

    describe('extra alert: N events in M days (kpi_event_count)', () => {
        let incidentReasonId: number;
        const alerts = async (zoneId: number) => await h.db.query(`SELECT * FROM operational_alerts WHERE kind = 'kpi_event_count' AND zone_id = $1 ORDER BY operational_alert_id`, [zoneId]);
        const incident = async (dispatchId: number) => await h.db.query(
            `INSERT INTO dispatch_incidents (dispatch_incident_id, dispatch_id, incident_reason_id, description) VALUES ($1, $2, $3, 'e2e')`, [randomUUID(), dispatchId, incidentReasonId]);
        // ST-385.2: the events this alert counts are the valid incidents of a delivery in execution (a fact of ST-385.1: the delivery is `in_transit` and has its
        // start event when the incident is written). A delivery in any other status keeps its incident but adds no event.
        const onTheRoad = async (zoneId: number) => {
            const dispatch = await fixtures.create({ zoneId, status: 'in_transit' });
            await h.db.query(
                `INSERT INTO dispatch_events (dispatch_id, event_type, actor_type, metadata, created_at) VALUES ($1, 'status_changed', 'user', $2::jsonb, NOW() - INTERVAL '1 hour')`,
                [dispatch.dispatchId, JSON.stringify({ previousStatus: 'out_for_delivery', status: 'in_transit' })],
            );
            return dispatch;
        };

        beforeAll(async () => {
            [{ incident_reason_id: incidentReasonId }] = await h.db.query('SELECT incident_reason_id FROM incident_reasons ORDER BY incident_reason_id LIMIT 1');
        });

        it('the administrator sets the extra alert in the rule of a zone, and it is stored with the rule', async () => {
            for (const zoneId of [zone, otherZone]) {
                const created = await send('post', `/kpi-rules/${LOWER}/versions`, 'admin', body({
                    deliveryZoneId: zoneId, exceptionJustification: 'Zona con alerta por conteo', targetValue: 5, criticalValue: 10, minSample: 20,
                    alertCountThreshold: 2, alertWindowDays: 7, changeReason: 'Alerta de incidencias',
                }));
                expect(created.status, JSON.stringify(created.body)).toBe(201);
                expect(created.body).toMatchObject({ alertCountThreshold: 2, alertWindowDays: 7 });
                ids[`alertRule${zoneId}`] = created.body.ruleVersionId;
            }
        });

        it('raises one alert when the zone reaches the threshold and none below it', async () => {
            const enough = [await onTheRoad(zone), await onTheRoad(zone)];
            for (const dispatch of enough) await incident(dispatch.dispatchId);
            await incident((await onTheRoad(otherZone)).dispatchId);
            // An incident of a delivery that is not on the road (here `scheduled`) is not an event of the indicator: the other zone stays at 1, below its threshold of 2.
            await incident((await fixtures.create({ zoneId: otherZone })).dispatchId);

            const run = await h.app.get(KpiEventAlertsService).evaluate();
            expect(run).toMatchObject({ failed: 0 });
            expect(run.reached).toBeGreaterThanOrEqual(1);

            const [alert, ...rest] = await alerts(zone);
            expect(rest).toHaveLength(0);
            expect(alert).toMatchObject({ kind: 'kpi_event_count', severity: 'warning', status: 'open', kpi_id: kpiIds[LOWER], zone_id: zone, dispatch_id: null, driver_id: null });
            expect(alert.detail).toEqual({
                kpiCode: LOWER, ruleVersionId: ids[`alertRule${zone}`], eventCount: 2, threshold: 2, windowDays: 7, scope: 'zone',
                from: addDays(today, -6), to: today,
            });
            expect(alert.detail).not.toHaveProperty('value');
            expect(await alerts(otherZone)).toHaveLength(0);
        });

        it('does not repeat the alert while it stays open', async () => {
            await h.app.get(KpiEventAlertsService).evaluate();
            await h.app.get(KpiEventAlertsService).evaluate();
            expect(await alerts(zone)).toHaveLength(1);
        });

        it('the supervisor sees it in the operational alerts, with its indicator', async () => {
            const response = await send('get', '/alerts?status=open&limit=100', 'supervisor');
            expect(response.status, JSON.stringify(response.body)).toBe(200);
            expect(response.body.data.find((alert: { zoneId: number; kind: string }) => alert.zoneId === zone && alert.kind === 'kpi_event_count')).toMatchObject({ kpiId: kpiIds[LOWER], severity: 'warning' });
        });

        it('the indicator is part of the subject: two indicators in one zone can both be open, the same one cannot', async () => {
            const insert = async (kpiCode: string) => await h.db.query(
                `INSERT INTO operational_alerts (kind, severity, zone_id, detail, status, kpi_id) VALUES ('kpi_event_count', 'warning', $1, '{}', 'open', $2)`, [otherZone, kpiIds[kpiCode]]);
            await insert(HIGHER);
            await insert(OTHER);
            await expect(insert(HIGHER)).rejects.toThrow(/uq_operational_alerts_open_subject/);
            await expect(h.db.query(`INSERT INTO operational_alerts (kind, severity, zone_id, detail, status) VALUES ('kpi_event_count', 'warning', $1, '{}', 'open')`, [otherZone])).rejects.toThrow(/chk_operational_alerts_kpi/);
            await h.db.query(`DELETE FROM operational_alerts WHERE kind = 'kpi_event_count' AND zone_id = $1`, [otherZone]);
        });

        it('once acknowledged it does not come back the same day while the condition holds', async () => {
            const [alert] = await alerts(zone);
            await h.db.query(`UPDATE operational_alerts SET status = 'acknowledged', acknowledged_by = $2, acknowledged_at = NOW() WHERE operational_alert_id = $1`, [alert.operational_alert_id, h.users.admin.id]);
            await h.app.get(KpiEventAlertsService).evaluate();
            const rows = await alerts(zone);
            expect(rows).toHaveLength(1);
            expect(rows[0].status).toBe('acknowledged');
        });

        it('a retired rule stops alerting: only the rules in force today are evaluated', async () => {
            const retired = await send('post', `/kpi-rules/${LOWER}/retire`, 'admin', { deliveryZoneId: zone, validTo: today, reason: 'Se deja de alertar en la zona' });
            expect(retired.status, JSON.stringify(retired.body)).toBe(200);
            await h.db.query(`DELETE FROM operational_alerts WHERE kind = 'kpi_event_count' AND zone_id = $1`, [zone]);
            await h.app.get(KpiEventAlertsService).evaluate();
            expect(await alerts(zone)).toHaveLength(0);
        });
    });
});
