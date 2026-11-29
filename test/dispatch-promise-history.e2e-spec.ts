// ST-383.1 (ES-383) — historial de promesas de entrega y regla de qué promesa se mide.
//
// AppModule real contra una base real: la aprobación, la reprogramación y la cancelación entran por HTTP; la
// cancelación del pedido entra por el puerto que usa el consumidor. Todo lleva un prefijo por corrida y se borra.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module.js';
import { AppConfig } from '../src/config/services/app.config.js';
import { localDate, localInstant, operatingDayAfter } from '../src/app/planning/domain/operating-calendar.js';
import { FakeOsrm } from '../src/app/planning/domain/plan-fixtures.helper-spec.js';
import { loadPlanningSettings } from '../src/app/planning/domain/planning-settings.js';
import { SettingsService } from '../src/modules/settings/services/settings.service.js';
import { MailerPort } from '../src/plugins/mailer/mailer.port.js';
import { OsrmPort } from '../src/plugins/osrm/osrm.port.js';
import { recordPromise, recordRouteShifts } from '../src/modules/dispatch/dispatch-promise-events/dispatch-promise-history.js';
import { TypeOrmExistingDispatchChanges } from '../src/modules/messaging/sales-order-intake/repositories/typeorm-existing-dispatch-changes.js';
import { HttpExceptionFilter } from '../src/shared/filters/index.js';
import { hashPassword } from '../src/shared/utils/crypto.util.js';
import { createDispatchStatusPublication } from './helpers/dispatch-status-publication.js';
import { withEventPurge } from './helpers/purge-append-only-events.js';
import { TrackedFixtures, type TrackedDispatch } from './helpers/tracked-dispatch.fixtures.js';

const TZ = 'America/La_Paz';

describe('Historial de promesas de entrega (e2e, ST-383.1)', () => {
    let app: INestApplication;
    let db: DataSource;
    let prefix: string;
    let token: string;
    let coordinatorId: number;
    let reasonCode: string;
    let mailResult: 'sent' | 'failed' = 'sent';
    let settings: SettingsService;
    const mails: { template: string; context: Record<string, any> }[] = [];
    const run = Date.now().toString(36).toUpperCase();
    const ref = `PH${run}`;
    const trackingBase = Math.floor(Math.random() * 80_000) + 10_000;
    const batchIds: number[] = [];
    const vehicleIds: number[] = [];
    let seq = 0;

    const post = (path: string, body: object) =>
        request(app.getHttpServer()).post(`/${prefix}${path}`).set({ Authorization: `Bearer ${token}` }).send(body);

    /** Bolivia day today + n. */
    const day = async (n: number): Promise<string> =>
        (await db.query(`SELECT ((NOW() AT TIME ZONE '${TZ}')::date + $1::int)::text AS d`, [n]))[0].d;
    /** 09:00-11:00 in Bolivia. */
    const slot = (date: string) => ({ windowStart: `${date}T13:00:00.000Z`, windowEnd: `${date}T15:00:00.000Z` });

    /** A delivery waiting for approval in its own provisional batch, with a 09:00-11:00 slot `offset` days from today. */
    const planned = async (offset: number, type = 'delivery') => {
        const n = ++seq;
        const [{ vehicle_id: vehicleId }] = await db.query(
            `INSERT INTO vehicles (vehicle_status_id, type, model, plate, capacity_kg, capacity_m3)
             VALUES ((SELECT vehicle_status_id FROM vehicle_statuses WHERE name = 'active'), 'van', 'ph e2e', $1, 100, 10)
             RETURNING vehicle_id`,
            [`P${run.slice(-5)}${n}`],
        );
        vehicleIds.push(vehicleId);
        const [{ route_batch_id: batchId }] = await db.query(
            `INSERT INTO route_batches (status, reviewer_user_id, vehicle_id, shift_date)
             VALUES ('provisional', $1, $2, DATE '2042-01-01' + $3::int) RETURNING route_batch_id`,
            [coordinatorId, vehicleId, n],
        );
        batchIds.push(batchId);
        const date = await day(offset);
        const [{ dispatch_id: dispatchId }] = await db.query(
            `INSERT INTO dispatches (dispatch_type_id, dispatch_status_id, route_batch_id, sequence_order, source_order_ref, tracking_code,
                    delivery_address, contact_name, contact_email, estimated_weight_kg, scheduled_window_start, scheduled_window_end)
             VALUES ((SELECT dispatch_type_id FROM dispatch_types WHERE name = $1),
                    (SELECT dispatch_status_id FROM dispatch_statuses WHERE name = 'in_planning'),
                    $2, 1, $3, $4, 'Dirección e2e', 'Cliente e2e', 'cliente@example.test', 1, $5, $6)
             RETURNING dispatch_id`,
            [type, batchId, `${ref}-${n}`, `DSP-2042-${String(trackingBase + n).padStart(5, '0')}`, slot(date).windowStart, slot(date).windowEnd],
        );
        return { dispatchId: Number(dispatchId), batchId: Number(batchId), date, sourceRef: `${ref}-${n}` };
    };

    const approve = async (target: { dispatchId: number; batchId: number }) => {
        const [{ version }] = await db.query(`SELECT version FROM dispatches WHERE dispatch_id = $1`, [target.dispatchId]);
        const [{ version: batchVersion }] = await db.query(`SELECT version FROM route_batches WHERE route_batch_id = $1`, [target.batchId]);
        const res = await post(`/route-batches/${target.batchId}/approve-promises`,
            { version: batchVersion, dispatches: [{ dispatchId: target.dispatchId, version }] });
        expect(res.status).toBe(200);
    };
    const reschedule = async (dispatchId: number, date: string) => {
        const res = await post(`/dispatches/${dispatchId}/reschedule`, { reasonCode, ...slot(date) });
        expect(res.status).toBe(200);
        return res.body as { rescheduleId: number };
    };

    const history = async (dispatchId: number) => (await db.query(
        `SELECT event_type, source, requested_by, actor_user_id, dispatch_reschedule_id, reconstructed, window_end, effective_at
           FROM dispatch_promise_events WHERE dispatch_id = $1 ORDER BY effective_at, dispatch_promise_event_id`,
        [dispatchId],
    )).map((row: any) => ({ ...row, window_end: row.window_end?.toISOString() ?? null }));
    const measured = async (dispatchId: number) => {
        const [row] = await db.query(`SELECT * FROM dispatch_measured_promises WHERE dispatch_id = $1`, [dispatchId]);
        return row && { ...row, window_end: row.window_end.toISOString() };
    };

    beforeAll(async () => {
        const moduleRef: TestingModule = await Test.createTestingModule({ imports: [AppModule] })
            .overrideProvider(MailerPort).useValue({ send: async (mail: any) => { mails.push(mail); return { status: mailResult }; } })
            .overrideProvider(OsrmPort).useValue(new FakeOsrm())
            .compile();
        app = moduleRef.createNestApplication();
        prefix = app.get(AppConfig).apiPrefix;
        app.setGlobalPrefix(prefix);
        app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true, transformOptions: { enableImplicitConversion: false } }));
        app.useGlobalFilters(new HttpExceptionFilter());
        await app.init();
        db = moduleRef.get(DataSource);
        settings = moduleRef.get(SettingsService);

        const username = `e2e_ph_${run}`;
        const [{ user_id }] = await db.query(
            `INSERT INTO users (role_id, full_name, username, password_hash, requires_pwd_change)
             VALUES ((SELECT role_id FROM roles WHERE name = 'coordinator'), $1, $1, $2, false) RETURNING user_id`,
            [username, await hashPassword('E2eTest1234')],
        );
        coordinatorId = user_id;
        token = (await request(app.getHttpServer()).post(`/${prefix}/auth/login`).send({ username, password: 'E2eTest1234' })).body.accessToken;
        reasonCode = `RES-P${run}`.slice(0, 30);
        await db.query(`INSERT INTO reschedule_reasons (code, name, category, active) VALUES ($1, $2, 'operations', TRUE)`, [reasonCode, `${ref} motivo`]);
    });

    afterAll(async () => {
        if (db?.isInitialized) {
            await withEventPurge(db, { dispatchRefs: [`${ref}%`], routeBatchIds: batchIds, userNames: [`e2e_ph_${run}`] }, async (manager) => {
                await manager.query(`DELETE FROM outbound_messages WHERE payload->'data'->>'salesOrderId' LIKE $1`, [`${ref}%`]);
                await manager.query(`DELETE FROM dispatches WHERE source_order_ref LIKE $1`, [`${ref}%`]);
                await manager.query(`DELETE FROM route_batches WHERE route_batch_id = ANY($1::int[])`, [batchIds]);
                await manager.query(`DELETE FROM vehicles WHERE vehicle_id = ANY($1::int[])`, [vehicleIds]);
                await manager.query(`DELETE FROM reschedule_reasons WHERE name LIKE $1`, [`${ref}%`]);
                await manager.query(`DELETE FROM users WHERE username = $1`, [`e2e_ph_${run}`]);
            });
        }
        await app?.close();
    });

    it('la aprobación inicia la promesa aunque el correo falle', async () => {
        const target = await planned(2);
        mailResult = 'failed';
        await approve(target);
        mailResult = 'sent';

        expect(await history(target.dispatchId)).toEqual([expect.objectContaining({
            event_type: 'promised', source: 'approval', requested_by: 'coordinator', actor_user_id: coordinatorId,
            reconstructed: false, window_end: slot(target.date).windowEnd,
        })]);
        expect(await measured(target.dispatchId)).toMatchObject({
            window_end: slot(target.date).windowEnd, promise_count: 1, replaced_after_expiry: false, excluded_by_cancellation: false,
        });
    });

    it('un cambio antes de vencer reemplaza la promesa y queda ligado a la reprogramación', async () => {
        const target = await planned(2);
        await approve(target);
        const later = await day(4);
        const { rescheduleId } = await reschedule(target.dispatchId, later);

        expect(await history(target.dispatchId)).toEqual([
            expect.objectContaining({ source: 'approval' }),
            expect.objectContaining({ source: 'coordinator_reschedule', requested_by: 'coordinator', actor_user_id: coordinatorId, dispatch_reschedule_id: rescheduleId }),
        ]);
        expect(await measured(target.dispatchId)).toMatchObject({
            window_end: slot(later).windowEnd, source: 'coordinator_reschedule', promise_count: 2, replaced_after_expiry: false,
        });
    });

    it('un cambio después de vencer no borra el incumplimiento: se sigue midiendo la promesa vencida', async () => {
        const target = await planned(-2);
        await approve(target);
        // The approval happened before that window expired.
        await backdateApproval(target.dispatchId, await day(-3));

        await reschedule(target.dispatchId, await day(3));
        await reschedule2(target.dispatchId);

        const row = await measured(target.dispatchId);
        expect(row).toMatchObject({ window_end: slot(target.date).windowEnd, source: 'approval', replaced_after_expiry: true });
    });

    /** The table rejects UPDATE, so an older approval is written by replacing the row. */
    async function backdateApproval(dispatchId: number, date: string): Promise<void> {
        await db.query(
            `WITH old AS (DELETE FROM dispatch_promise_events WHERE dispatch_id = $1 RETURNING *)
             INSERT INTO dispatch_promise_events (dispatch_id, actor_user_id, event_type, source, requested_by, window_start, window_end, effective_at)
             SELECT dispatch_id, actor_user_id, event_type, source, requested_by, window_start, window_end, $2::date FROM old`,
            [dispatchId, date],
        );
    }

    /** A second change after the breach, back to `scheduled` first: the measured promise must not move. */
    async function reschedule2(dispatchId: number): Promise<void> {
        await db.query(
            `UPDATE dispatches SET dispatch_status_id = (SELECT dispatch_status_id FROM dispatch_statuses WHERE name = 'scheduled') WHERE dispatch_id = $1`,
            [dispatchId],
        );
        await reschedule(dispatchId, await day(5));
    }

    it('un despacho prometido sin historial conserva la ventana reemplazada como primera promesa', async () => {
        const target = await planned(2);
        await db.query(
            `UPDATE dispatches SET dispatch_status_id = (SELECT dispatch_status_id FROM dispatch_statuses WHERE name = 'scheduled') WHERE dispatch_id = $1`,
            [target.dispatchId],
        );
        await reschedule(target.dispatchId, await day(4));

        expect(await history(target.dispatchId)).toEqual([
            expect.objectContaining({ source: 'previous_window', requested_by: null, reconstructed: true, window_end: slot(target.date).windowEnd }),
            expect.objectContaining({ source: 'coordinator_reschedule', reconstructed: false }),
        ]);
    });

    it('cancelar antes de vencer deja la entrega fuera y no inventa quién la pidió', async () => {
        const target = await planned(2);
        await approve(target);
        expect((await post(`/dispatches/${target.dispatchId}/cancel`, { reason: 'Prueba e2e' })).status).toBe(200);

        expect((await history(target.dispatchId))[1]).toMatchObject({
            event_type: 'cancelled', source: 'coordinator_cancellation', requested_by: null, actor_user_id: coordinatorId, window_end: null,
        });
        expect(await measured(target.dispatchId)).toMatchObject({
            cancellation_source: 'coordinator_cancellation', cancellation_requested_by: null, excluded_by_cancellation: true,
        });
    });

    it('cancelar después de vencer no excluye; la cancelación del pedido queda como tal', async () => {
        const target = await planned(-2);
        await approve(target);
        // The order can only cancel on its own while it is being planned: the state of a promised delivery that was re-planned.
        await db.query(
            `UPDATE dispatches SET dispatch_status_id = (SELECT dispatch_status_id FROM dispatch_statuses WHERE name = 'in_planning') WHERE dispatch_id = $1`,
            [target.dispatchId],
        );
        const changes = new TypeOrmExistingDispatchChanges(db, createDispatchStatusPublication(db));
        const cancelledAt = new Date().toISOString();
        const outcome = await db.transaction(async (manager) =>
            await changes.cancel({ salesOrderId: target.sourceRef, source: 'marketplace', cancelledAt, reason: 'Cliente' }, { manager }));

        expect(outcome).toMatchObject({ status: 'applied' });
        const row = await measured(target.dispatchId);
        expect(row).toMatchObject({ cancellation_source: 'order_cancellation', excluded_by_cancellation: false });
        expect(row.cancelled_at.toISOString()).toBe(cancelledAt);
    });

    it('una parada aprobada movida por la ruta queda registrada una sola vez; una sin aprobar no', async () => {
        const approved = await planned(2);
        await approve(approved);
        const waiting = await planned(2);
        const later = await day(4);
        await db.query(`UPDATE dispatches SET scheduled_window_start = $2, scheduled_window_end = $3 WHERE dispatch_id = ANY($1::int[])`,
            [[approved.dispatchId, waiting.dispatchId], slot(later).windowStart, slot(later).windowEnd]);

        await recordRouteShifts(db.manager, [approved.dispatchId, waiting.dispatchId]);
        await recordRouteShifts(db.manager, [approved.dispatchId, waiting.dispatchId]);

        expect(await history(approved.dispatchId)).toEqual([
            expect.objectContaining({ source: 'approval' }),
            expect.objectContaining({ source: 'route_shift', requested_by: 'system', window_end: slot(later).windowEnd }),
        ]);
        expect(await history(waiting.dispatchId)).toEqual([]);
    });

    it('un recojo no entra en el historial', async () => {
        const target = await planned(2, 'warehouse_return_pickup');
        await recordPromise(db.manager, { dispatchId: target.dispatchId, source: 'approval', requestedBy: 'coordinator' });
        expect(await history(target.dispatchId)).toEqual([]);
    });

    it('si el historial falla, la reprogramación entera se deshace', async () => {
        const target = await planned(2);
        await approve(target);
        await db.query(`CREATE FUNCTION fn_e2e_ph_fail_${run}() RETURNS TRIGGER AS $$ BEGIN IF NEW.dispatch_id = ${target.dispatchId} THEN RAISE EXCEPTION 'e2e'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
        await db.query(`CREATE TRIGGER trg_e2e_ph_fail_${run} BEFORE INSERT ON dispatch_promise_events FOR EACH ROW EXECUTE FUNCTION fn_e2e_ph_fail_${run}()`);
        try {
            const res = await post(`/dispatches/${target.dispatchId}/reschedule`, { reasonCode, ...slot(await day(4)) });
            expect(res.status).toBe(500);
        } finally {
            await db.query(`DROP TRIGGER trg_e2e_ph_fail_${run} ON dispatch_promise_events`);
            await db.query(`DROP FUNCTION fn_e2e_ph_fail_${run}()`);
        }
        const [{ end }] = await db.query(`SELECT scheduled_window_end AS end FROM dispatches WHERE dispatch_id = $1`, [target.dispatchId]);
        expect(end.toISOString()).toBe(slot(target.date).windowEnd);
        expect(await db.query(`SELECT 1 FROM dispatch_reschedules WHERE dispatch_id = $1`, [target.dispatchId])).toEqual([]);
        expect(await history(target.dispatchId)).toHaveLength(1);
    });

    describe('reprogramación del cliente', () => {
        const SETTINGS_UNDER_TEST: Record<string, string> = {
            stop_service_minutes: '15', planning_margin_pct: '20', warehouse_prep_lead_minutes: '60', reschedule_code_expiry_minutes: '10',
        };
        const originals = new Map<string, string>();
        let fixtures: TrackedFixtures;
        let warehouseId = 0;
        let d2 = '';
        let d3 = '';

        const setSetting = async (key: string, value: string) => {
            await db.query(`UPDATE settings SET setting_value = $2, updated_at = NOW() WHERE setting_key = $1`, [key, value]);
            await settings.refresh();
        };

        beforeAll(async () => {
            fixtures = new TrackedFixtures(db, `${ref}C`);
            for (const [key, value] of Object.entries(SETTINGS_UNDER_TEST)) {
                const [row] = await db.query(`SELECT setting_value FROM settings WHERE setting_key = $1`, [key]);
                originals.set(key, row.setting_value);
                await setSetting(key, value);
            }
            const calendar = (await loadPlanningSettings(settings)).values!.calendar;
            const today = localDate(new Date());
            d2 = operatingDayAfter(today, 2, calendar);
            d3 = operatingDayAfter(today, 3, calendar);
            warehouseId = (await fixtures.warehouses())[0].id;
        });

        afterAll(async () => {
            for (const [key, value] of originals) await setSetting(key, value);
            await fixtures?.cleanup();
        });

        const approvalOf = async (dispatch: TrackedDispatch) =>
            await recordPromise(db.manager, { dispatchId: dispatch.dispatchId, source: 'approval', requestedBy: 'coordinator' });

        /**
         * The customer, approved for D3, and an open batch on D2 with one stop. With `unnotified`, that stop was
         * approved for 14:00-16:00 but its notice never arrived, so the route may give it another slot.
         */
        const scenario = async (options: { unnotified?: boolean } = {}) => {
            const zoneId = await fixtures.createZone('C');
            const batch = async (date: string) =>
                await fixtures.createBatch({ shiftDate: date, vehicleId: await fixtures.createVehicle(), zoneId, warehouseId });
            const ownBatch = await batch(d3);
            const own = await fixtures.create({
                routeBatchId: ownBatch, zoneId, warehouseId, km: 1, sequence: 1, weightKg: 10,
                windowStart: localInstant(d3, '09:00'), windowEnd: localInstant(d3, '11:00'),
            });
            const destination = await batch(d2);
            const [from, to] = options.unnotified ? ['14:00', '16:00'] : ['09:00', '11:00'];
            const stop = await fixtures.create({
                routeBatchId: destination, zoneId, warehouseId, km: 2, sequence: 1, weightKg: 1,
                ...(options.unnotified && { notifiedAt: null }),
                windowStart: localInstant(d2, from), windowEnd: localInstant(d2, to),
            });
            await approvalOf(stop);
            return { own, stop };
        };

        /** Code, proof, slots and rescheduling through the public endpoints; moves to D2. */
        const customerReschedules = async (token: string) => {
            const http = () => request(app.getHttpServer());
            const base = `/${prefix}/public/tracking/${token}`;
            expect((await http().post(`${base}/verification-code`)).status).toBe(200);
            const code = mails.filter((mail) => mail.template === 'reschedule-code').at(-1)!.context.code;
            const { body: { proof } } = await http().post(`${base}/verification-code/verify`).send({ code }).expect(200);
            const { body: { slots } } = await http().get(`${base}/slots`).set('X-Verification-Proof', proof).expect(200);
            const slot = slots.find((candidate: { deliveryDate: string }) => candidate.deliveryDate === d2);
            const res = await http().post(`${base}/reschedule`).set('X-Verification-Proof', proof).send({ slotId: slot.slotId });
            expect(res.status).toBe(200);
            return res.body as { windowEnd: string };
        };

        const rescheduleIdOf = async (dispatchId: number): Promise<number> =>
            (await db.query(`SELECT dispatch_reschedule_id AS id FROM dispatch_reschedules WHERE dispatch_id = $1`, [dispatchId]))[0].id;

        it('antes de vencer reemplaza la promesa, pedida por el cliente y ligada a su reprogramación', async () => {
            const { own, stop } = await scenario();
            await approvalOf(own);

            const result = await customerReschedules(own.token);

            expect(await history(own.dispatchId)).toEqual([
                expect.objectContaining({ source: 'approval' }),
                expect.objectContaining({
                    source: 'customer_reschedule', requested_by: 'customer', actor_user_id: null, reconstructed: false,
                    dispatch_reschedule_id: await rescheduleIdOf(own.dispatchId), window_end: result.windowEnd,
                }),
            ]);
            expect(await measured(own.dispatchId)).toMatchObject({
                source: 'customer_reschedule', requested_by: 'customer', window_end: result.windowEnd, replaced_after_expiry: false,
            });
            // The notified stop keeps its slot: no new promise for it.
            expect(await history(stop.dispatchId)).toHaveLength(1);
        });

        it('después de vencer se sigue midiendo la promesa vencida', async () => {
            const { own } = await scenario();
            const expiredDay = await day(-2);
            await db.query(
                `INSERT INTO dispatch_promise_events (dispatch_id, event_type, source, requested_by, window_start, window_end, effective_at)
                 VALUES ($1, 'promised', 'approval', 'coordinator', $2, $3, $2::timestamptz - INTERVAL '1 day')`,
                [own.dispatchId, slot(expiredDay).windowStart, slot(expiredDay).windowEnd],
            );

            await customerReschedules(own.token);

            expect(await history(own.dispatchId)).toEqual([
                expect.objectContaining({ source: 'approval' }),
                expect.objectContaining({ source: 'customer_reschedule', requested_by: 'customer' }),
            ]);
            expect(await measured(own.dispatchId)).toMatchObject({
                source: 'approval', window_end: slot(expiredDay).windowEnd, promise_count: 2, replaced_after_expiry: true,
            });
        });

        it('una parada aprobada que la reprogramación mueve de hora queda como route_shift una sola vez', async () => {
            const { own, stop } = await scenario({ unnotified: true });
            await approvalOf(own);

            await customerReschedules(own.token);

            const [{ end }] = await db.query(`SELECT scheduled_window_end AS end FROM dispatches WHERE dispatch_id = $1`, [stop.dispatchId]);
            expect(end.toISOString()).not.toBe(localInstant(d2, '16:00').toISOString());
            expect(await history(stop.dispatchId)).toEqual([
                expect.objectContaining({ source: 'approval', window_end: localInstant(d2, '16:00').toISOString() }),
                expect.objectContaining({ source: 'route_shift', requested_by: 'system', dispatch_reschedule_id: null, window_end: end.toISOString() }),
            ]);
        });
    });
});
