import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';
import { AppModule } from '../src/app.module.js';
import { AppConfig } from '../src/config/services/app.config.js';
import { hashPassword } from '../src/shared/utils/crypto.util.js';
import { HttpExceptionFilter } from '../src/shared/filters/index.js';
import { withEventPurge } from './helpers/purge-append-only-events.js';

describe('Return pickup exception: POST /dispatches/:id/return-pickup/exception (ST-308.4)', () => {
    let app: INestApplication;
    let db: DataSource;
    let prefix: string;
    const run = Date.now().toString(36).toUpperCase();
    const tag = `ST3084-${run}`;
    const batchIds: number[] = [];
    const dispatchIds: number[] = [];
    const evidenceIds: string[] = [];
    const incidentIds: string[] = [];
    const tokens: Record<string, string> = {};
    const users: Record<string, number> = {};
    const statusIds: Record<string, number> = {};
    let pickupTypeId: number;
    let deliveryTypeId: number;
    let reasonCode: string;

    const auth = (who = 'driver') => ({ Authorization: `Bearer ${tokens[who]}` });
    const report = (id: number | string, payload: object, who = 'driver') => request(app.getHttpServer()).post(`/${prefix}/dispatches/${id}/return-pickup/exception`).set(auth(who)).send(payload);

    async function pickup(options: { status?: string; ref?: string; type?: number; packages?: string[] } = {}): Promise<number> {
        const [{ route_batch_id: batchId }] = await db.query(
            `INSERT INTO route_batches (driver_id, shift_date, status) VALUES ($1, DATE '2040-04-01' + $2::int, 'in_execution') RETURNING route_batch_id`,
            [users.driver, batchIds.length],
        );
        batchIds.push(batchId);
        const [{ dispatch_id: id }] = await db.query(
            `INSERT INTO dispatches (dispatch_type_id, dispatch_status_id, route_batch_id, sequence_order, source_order_ref, tracking_code, delivery_address)
             VALUES ($1,$2,$3,1,$4,$5,'ST-308.4 return pickup exception test address') RETURNING dispatch_id`,
            [options.type ?? pickupTypeId, statusIds[options.status ?? 'in_transit'], batchId, options.ref ?? `${tag}-${batchId}`, `DSP-2026-${String((Date.now() + batchId) % 100000).padStart(5, '0')}`],
        );
        dispatchIds.push(id);
        for (const packageId of options.packages ?? []) {
            await db.query(`INSERT INTO dispatch_packages (dispatch_id, external_package_id, length_cm, width_cm, height_cm, gross_weight_kg) VALUES ($1,$2,10,10,10,1)`, [id, packageId]);
        }
        return id;
    }

    async function evidence(dispatchId: number, type = 'photo'): Promise<string> {
        const id = uuidv7();
        evidenceIds.push(id);
        await db.query(`INSERT INTO delivery_evidences (delivery_evidence_id, dispatch_id, type, file_url) VALUES ($1,$2,$3,'https://files.test/e.jpg')`, [id, dispatchId, type]);
        return id;
    }

    const body = (extra: Record<string, unknown> = {}) => {
        const incidentId = uuidv7();
        incidentIds.push(incidentId);
        return {
            eventId: uuidv7(), incidentId, reasonCode, nextStep: 'await_new_instructions',
            items: [{ packageId: 'PKG-1', expectedQuantity: 2, observedQuantity: 1 }], occurredAt: new Date(Date.now() - 60_000).toISOString(), ...extra,
        };
    };
    const statusOf = async (id: number) =>
        (await db.query(`SELECT ds.name FROM dispatches d JOIN dispatch_statuses ds ON ds.dispatch_status_id = d.dispatch_status_id WHERE d.dispatch_id = $1`, [id]))[0].name as string;
    const queued = async (id: number) => await db.query(
        `SELECT m.message_id, m.payload->'data' AS data FROM outbound_messages m
           JOIN dispatches d ON d.source_order_ref = m.payload->'data'->>'rmaId'
          WHERE d.dispatch_id = $1 AND m.type = 'dispatch.return_pickup.exception_reported'`, [id]);
    const counter = async (id: number) => (await db.query(`SELECT return_pickup_record_version AS v FROM dispatches WHERE dispatch_id = $1`, [id]))[0].v as number;

    beforeAll(async () => {
        const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
        app = moduleRef.createNestApplication();
        prefix = app.get(AppConfig).apiPrefix;
        app.setGlobalPrefix(prefix);
        app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true, transformOptions: { enableImplicitConversion: false } }));
        app.useGlobalFilters(new HttpExceptionFilter());
        await app.init();
        db = moduleRef.get(DataSource);

        const passwordHash = await hashPassword('E2eTest1234');
        for (const who of ['driver', 'foreign', 'coordinator']) {
            const [{ role_id: roleId }] = await db.query(`SELECT role_id FROM roles WHERE name = $1`, [who === 'coordinator' ? 'coordinator' : 'driver']);
            const username = `e2e_st3084_${who}_${run}`;
            const [{ user_id: id }] = await db.query(
                `INSERT INTO users (role_id, full_name, username, password_hash, requires_pwd_change) VALUES ($1,$2,$3,$4,false) RETURNING user_id`,
                [roleId, `ST-308.4 ${who}`, username, passwordHash],
            );
            users[who] = id;
            const login = await request(app.getHttpServer()).post(`/${prefix}/auth/login`).send({ username, password: 'E2eTest1234' });
            expect(login.status).toBe(200);
            tokens[who] = login.body.accessToken;
        }
        for (const row of await db.query('SELECT name, dispatch_status_id FROM dispatch_statuses')) statusIds[row.name] = row.dispatch_status_id;
        [{ dispatch_type_id: pickupTypeId }] = await db.query(`SELECT dispatch_type_id FROM dispatch_types WHERE name='warehouse_return_pickup'`);
        [{ dispatch_type_id: deliveryTypeId }] = await db.query(`SELECT dispatch_type_id FROM dispatch_types WHERE name='delivery'`);
        // An active reason whose code fits Inventory's contract once its hyphens become underscores.
        const [reason] = await db.query(`SELECT code FROM incident_reasons WHERE active = TRUE AND deleted_at IS NULL AND code ~ '^[A-Z][A-Z0-9-]{1,39}$' ORDER BY incident_reason_id LIMIT 1`);
        reasonCode = reason.code;
    }, 30000);

    afterAll(async () => {
        if (db?.isInitialized) await withEventPurge(db, { dispatchRefs: [`${tag}%`], routeBatchIds: batchIds, userNames: [`e2e_st3084_%_${run}`] }, async (manager) => {
            await manager.query(`DELETE FROM outbound_messages WHERE payload->'data'->>'rmaId' LIKE $1`, [`${tag}%`]);
            await manager.query('DELETE FROM dispatch_incidents WHERE dispatch_id = ANY($1::int[])', [dispatchIds]);
            await manager.query('DELETE FROM delivery_evidences WHERE delivery_evidence_id = ANY($1::uuid[])', [evidenceIds]);
            await manager.query('DELETE FROM dispatches WHERE source_order_ref LIKE $1', [`${tag}%`]);
            await manager.query('DELETE FROM route_batches WHERE route_batch_id = ANY($1::int[])', [batchIds]);
            await manager.query('DELETE FROM users WHERE username LIKE $1', [`e2e_st3084_%_${run}`]);
        });
        await app?.close();
    });

    it('sin token → 401; el coordinador y otro repartidor → 403', async () => {
        const id = await pickup();
        expect((await request(app.getHttpServer()).post(`/${prefix}/dispatches/${id}/return-pickup/exception`).send(body())).status).toBe(401);
        expect((await report(id, body(), 'coordinator')).status).toBe(403);
        expect((await report(id, body(), 'foreign')).status).toBe(403);
        expect(await queued(id)).toEqual([]);
    });

    it('registra la incidencia y publica exception_reported sin cambiar el estado del recojo', async () => {
        const id = await pickup({ packages: ['PKG-1'] });
        const photo = await evidence(id);
        const payload = body({ evidenceIds: [photo], description: 'Solo entregó una caja.' });

        const res = await report(id, payload);

        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(res.body).toEqual({ dispatchId: id, incidentId: payload.incidentId, status: 'in_transit', recordVersion: 1, nextStep: 'await_new_instructions', alreadyReported: false });
        expect(await statusOf(id)).toBe('in_transit');
        expect((await db.query('SELECT count(*)::int AS n FROM dispatch_incidents WHERE dispatch_incident_id = $1 AND dispatch_id = $2', [payload.incidentId, id]))[0].n).toBe(1);
        const [message, ...more] = await queued(id);
        expect(more).toEqual([]);
        expect(message.data).toMatchObject({
            pickupDispatchId: id, recordVersion: 1, incidentId: payload.incidentId, nextStep: 'await_new_instructions',
            reasonCode: reasonCode.replace(/-/g, '_'), items: [{ packageId: 'PKG-1', expectedQuantity: 2, observedQuantity: 1 }], evidenceRefs: [photo],
        });
        expect(JSON.stringify(message.data)).not.toContain('Solo entregó');
        expect(await counter(id)).toBe(1);
    });

    it('es idempotente por eventId: el reintento devuelve el resultado original y no registra ni publica nada más', async () => {
        const id = await pickup();
        const payload = body();
        await report(id, payload);

        const retry = await report(id, payload);

        expect(retry.status).toBe(200);
        expect(retry.body).toMatchObject({ incidentId: payload.incidentId, recordVersion: 1, alreadyReported: true });
        expect(await queued(id)).toHaveLength(1);
        expect((await db.query('SELECT count(*)::int AS n FROM dispatch_incidents WHERE dispatch_id = $1', [id]))[0].n).toBe(1);
        expect(await counter(id)).toBe(1);
    });

    it('un eventId usado en otro despacho → 409 EVENT_ID_ALREADY_USED; un incidentId repetido → 409 INCIDENT_ID_ALREADY_USED', async () => {
        const first = await pickup();
        const second = await pickup();
        const payload = body();
        await report(first, payload);

        const eventReuse = await report(second, { ...body(), eventId: payload.eventId });
        const incidentReuse = await report(second, { ...body(), incidentId: payload.incidentId });

        expect(eventReuse.status).toBe(409);
        expect(eventReuse.body.error).toBe('EVENT_ID_ALREADY_USED');
        expect(incidentReuse.status).toBe(409);
        expect(incidentReuse.body.error).toBe('INCIDENT_ID_ALREADY_USED');
        expect(await queued(second)).toEqual([]);
    });

    it('cantidades iguales, ítem sin identificador, ítem repetido o un bulto que no es del recojo → 422 y no escribe nada', async () => {
        const id = await pickup({ packages: ['PKG-1'] });

        for (const items of [
            [{ packageId: 'PKG-1', expectedQuantity: 1, observedQuantity: 1 }],
            [{ expectedQuantity: 1, observedQuantity: 0 }],
            [{ packageId: 'PKG-1', itemCode: 'SKU-1', expectedQuantity: 1, observedQuantity: 0 }],
            [{ packageId: 'PKG-1', expectedQuantity: 2, observedQuantity: 1 }, { packageId: 'PKG-1', expectedQuantity: 3, observedQuantity: 1 }],
            [{ packageId: 'PKG-OTHER', expectedQuantity: 2, observedQuantity: 1 }],
        ]) {
            const res = await report(id, body({ items }));
            expect(res.status, JSON.stringify(items)).toBe(422);
            expect(res.body.error).toBe('RETURN_PICKUP_EXCEPTION_ITEMS_INVALID');
        }
        expect(await queued(id)).toEqual([]);
        expect(await counter(id)).toBe(0);
    });

    it('una causal que no está en el catálogo → 404; una evidencia de otro despacho → 422; una hora en el futuro → 422', async () => {
        const id = await pickup();
        const other = await pickup();
        const foreignPhoto = await evidence(other);

        expect((await report(id, body({ reasonCode: 'NOT-A-REASON' }))).status).toBe(404);
        const badEvidence = await report(id, body({ evidenceIds: [foreignPhoto] }));
        expect(badEvidence.status).toBe(422);
        expect(badEvidence.body.error).toBe('RETURN_PICKUP_EXCEPTION_EVIDENCE_INVALID');
        const future = await report(id, body({ occurredAt: new Date(Date.now() + 3 * 3600_000).toISOString() }));
        expect(future.body.error).toBe('RETURN_PICKUP_EXCEPTION_TIME_INVALID');
        expect(await queued(id)).toEqual([]);
        expect((await db.query('SELECT count(*)::int AS n FROM dispatch_incidents WHERE dispatch_id = $1', [id]))[0].n).toBe(0);
    });

    it('fuera de in_transit / picked_up_in_transit → 409; un recojo manual (sin RMA) → 409; un despacho que no es recojo → 409', async () => {
        const assigned = await pickup({ status: 'assigned' });
        const manual = await pickup({ ref: `MANUAL-${tag}-${Date.now()}` });
        const delivery = await pickup({ type: deliveryTypeId });

        expect((await report(assigned, body())).body.error).toBe('RETURN_PICKUP_EXCEPTION_NOT_ALLOWED');
        expect((await report(manual, body())).body.error).toBe('RETURN_PICKUP_HAS_NO_RMA');
        expect((await report(delivery, body())).body.error).toBe('DISPATCH_NOT_RETURN_PICKUP');
        for (const id of [assigned, manual, delivery]) expect(await queued(id)).toEqual([]);
    });

    it('también se puede informar con lo ya recogido (picked_up_in_transit) y la versión sigue la secuencia del recojo', async () => {
        const id = await pickup({ status: 'picked_up_in_transit' });

        const first = await report(id, body());
        const second = await report(id, body({ nextStep: 'request_cancellation', items: [{ itemCode: 'SKU-9', expectedQuantity: 3, observedQuantity: 0 }] }));

        expect([first.body.recordVersion, second.body.recordVersion]).toEqual([1, 2]);
        expect(second.body.nextStep).toBe('request_cancellation');
        expect(await statusOf(id)).toBe('picked_up_in_transit');
    });

    it('un cuerpo inválido → 400 (sin eventId, sin ítems, siguiente paso desconocido, campo ajeno)', async () => {
        const id = await pickup();
        const valid = body();

        for (const broken of [{ ...valid, eventId: undefined }, { ...valid, items: [] }, { ...valid, nextStep: 'whatever' }, { ...valid, extra: 1 }]) {
            expect((await report(id, broken)).status).toBe(400);
        }
        expect((await report('abc', valid)).status).toBe(400);
    });
});
