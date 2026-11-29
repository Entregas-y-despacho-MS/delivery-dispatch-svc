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

describe('Customer return pickup: POST /dispatches/:id/return-pickup and /arrived-at-warehouse (ST-80.2)', () => {
    let app: INestApplication;
    let db: DataSource;
    let prefix: string;
    const run = Date.now().toString(36).toUpperCase();
    const tag = `ST802-${run}`;
    const batchIds: number[] = [];
    const dispatchIds: number[] = [];
    const evidenceIds: string[] = [];
    const tokens: Record<string, string> = {};
    const users: Record<string, number> = {};
    const statusIds: Record<string, number> = {};
    let pickupTypeId: number;

    const auth = (who = 'driver') => ({ Authorization: `Bearer ${tokens[who]}` });
    const post = (path: string, body: object, who = 'driver') => request(app.getHttpServer()).post(`/${prefix}${path}`).set(auth(who)).send(body);
    const patchStatus = (id: number, body: object, who = 'driver') => request(app.getHttpServer()).patch(`/${prefix}/dispatches/${id}/status`).set(auth(who)).send(body);

    async function pickup(initialStatus = 'in_transit'): Promise<number> {
        const [{ route_batch_id: batchId }] = await db.query(
            `INSERT INTO route_batches (driver_id, shift_date, status) VALUES ($1, DATE '2040-03-01' + $2::int, 'in_execution') RETURNING route_batch_id`,
            [users.driver, batchIds.length],
        );
        batchIds.push(batchId);
        const [{ dispatch_id: id }] = await db.query(
            `INSERT INTO dispatches (dispatch_type_id, dispatch_status_id, route_batch_id, sequence_order,
                                    source_order_ref, tracking_code, delivery_address)
             VALUES ($1,$2,$3,1,$4,$5,'ST-80.2 return pickup test address') RETURNING dispatch_id`,
            [pickupTypeId, statusIds[initialStatus], batchId, `${tag}-${batchId}`, `DSP-2026-${String((Date.now() + batchId) % 100000).padStart(5, '0')}`],
        );
        dispatchIds.push(id);
        return id;
    }

    /**
     * ST-299.3: the pickup belongs to an approved RMA of a complaint case (what ST-308.3 leaves), so the driver's events reach CRM.
     * The claimed dispatch only has to exist: the pickup itself serves.
     */
    async function withComplaint(pickupId: number): Promise<{ crmCaseId: string; complaintId: number }> {
        const [{ source_order_ref: rmaId }] = await db.query('SELECT source_order_ref FROM dispatches WHERE dispatch_id=$1', [pickupId]);
        const crmCaseId = `CRM-${tag}-${pickupId}`;
        const [{ delivery_complaint_case_id: complaintId }] = await db.query(
            `INSERT INTO delivery_complaint_cases (
                message_id, source, crm_case_id, case_version, dispatch_id, reason_code, affected_items, opened_at,
                investigation_status, assigned_user_id, assigned_at, investigation_started_at, verdict, decision_reason,
                decided_by_user_id, decided_at, authorization_request_id, rma_id, authorization_status, authorization_decided_at
             ) VALUES (gen_random_uuid(), 'crm', $1, 2, $2, 'DAMAGED_ITEM', '[{"itemCode":"SKU-1","quantity":1}]'::jsonb, NOW(),
                'decided', $3, NOW(), NOW(), 'request_RMA', 'confirmed damage', $3, NOW(), $5, $4, 'approved', NOW())
             RETURNING delivery_complaint_case_id`,
            [crmCaseId, pickupId, users.driver, rmaId, uuidv7()],
        );
        return { crmCaseId, complaintId };
    }
    const crmUpdates = (crmCaseId: string) => db.query(
        `SELECT record_version, status, payload->'data' AS data FROM outbound_messages
          WHERE type = 'dispatch.delivery_complaint.updated' AND crm_case_id = $1 ORDER BY record_version`,
        [crmCaseId],
    ) as Promise<{ record_version: number; status: string; data: Record<string, unknown> }[]>;

    async function insertEvidence(dispatchId: number, type: string, fileUrl: string): Promise<string> {
        const evidenceId = uuidv7();
        evidenceIds.push(evidenceId);
        await db.query(`INSERT INTO delivery_evidences (delivery_evidence_id, dispatch_id, type, file_url) VALUES ($1,$2,$3,$4)`, [evidenceId, dispatchId, type, fileUrl]);
        return evidenceId;
    }

    async function status(id: number): Promise<string> {
        const [row] = await db.query(
            `SELECT ds.name FROM dispatches d JOIN dispatch_statuses ds ON ds.dispatch_status_id=d.dispatch_status_id WHERE d.dispatch_id=$1`, [id],
        );
        return row.name;
    }

    const gps = { lat: -16.5001, lng: -68.1193, accuracy: 8.4 };
    const complete = { originalPackaging: true, completeParts: true, noMisuseDamage: true };
    const body = (photoId: string, signatureId: string, extra: Record<string, unknown> = {}) => ({
        eventId: uuidv7(), checklist: complete, photoId, signatureId, occurredAt: new Date(Date.now() - 60_000).toISOString(), ...gps, ...extra,
    });
    const arrivalBody = (extra: Record<string, unknown> = {}) => ({ eventId: uuidv7(), occurredAt: new Date().toISOString(), ...gps, ...extra });
    const statusBody = (target: string) => ({ status: target, eventId: uuidv7(), occurredAt: new Date().toISOString(), ...gps });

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
        for (const who of ['driver', 'foreign']) {
            const [{ role_id: roleId }] = await db.query(`SELECT role_id FROM roles WHERE name='driver'`);
            const username = `e2e_st802_${who}_${run}`;
            const [{ user_id: id }] = await db.query(
                `INSERT INTO users (role_id, full_name, username, password_hash, requires_pwd_change) VALUES ($1,$2,$3,$4,false) RETURNING user_id`,
                [roleId, `ST-80.2 ${who}`, username, passwordHash],
            );
            users[who] = id;
            const login = await request(app.getHttpServer()).post(`/${prefix}/auth/login`).send({ username, password: 'E2eTest1234' });
            expect(login.status).toBe(200);
            tokens[who] = login.body.accessToken;
        }
        for (const row of await db.query('SELECT name, dispatch_status_id FROM dispatch_statuses')) statusIds[row.name] = row.dispatch_status_id;
        [{ dispatch_type_id: pickupTypeId }] = await db.query(`SELECT dispatch_type_id FROM dispatch_types WHERE name='warehouse_return_pickup'`);
    }, 30000);

    afterAll(async () => {
        if (db?.isInitialized) await withEventPurge(db, { dispatchRefs: [`${tag}%`], routeBatchIds: batchIds, userNames: [`e2e_st802_%_${run}`] }, async (manager) => {
            await manager.query('DELETE FROM delivery_evidences WHERE delivery_evidence_id = ANY($1::uuid[])', [evidenceIds]);
            await manager.query('DELETE FROM outbound_messages WHERE payload->\'data\'->>\'salesOrderId\' LIKE $1', [`${tag}%`]);
            await manager.query('DELETE FROM outbound_messages WHERE crm_case_id LIKE $1', [`CRM-${tag}-%`]);
            await manager.query('DELETE FROM delivery_complaint_cases WHERE crm_case_id LIKE $1', [`CRM-${tag}-%`]);
            await manager.query('DELETE FROM dispatches WHERE source_order_ref LIKE $1', [`${tag}%`]);
            await manager.query('DELETE FROM route_batches WHERE route_batch_id = ANY($1::int[])', [batchIds]);
            await manager.query('DELETE FROM users WHERE username LIKE $1', [`e2e_st802_%_${run}`]);
        });
        await app?.close();
    });

    it('walks the pickup cycle out_for_delivery -> in_transit like a delivery', async () => {
        const id = await pickup('out_for_delivery');

        const response = await patchStatus(id, statusBody('in_transit'));

        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({ dispatchId: id, status: 'in_transit', previousStatus: 'out_for_delivery' });
        expect(await status(id)).toBe('in_transit');
    });

    it('rejects an incomplete checklist without observations with 422 and changes nothing', async () => {
        const id = await pickup();
        const photoId = await insertEvidence(id, 'photo', 'https://files.test/p.jpg');
        const signatureId = await insertEvidence(id, 'signature', 'https://files.test/s.png');

        for (const observations of [undefined, '', '   ']) {
            const response = await post(`/dispatches/${id}/return-pickup`, body(photoId, signatureId, { checklist: { ...complete, completeParts: false }, observations }));
            expect(response.status).toBe(422);
            expect(response.body.error).toBe('RETURN_PICKUP_OBSERVATIONS_REQUIRED');
        }
        expect(await status(id)).toBe('in_transit');
        expect((await db.query('SELECT count(*)::int AS count FROM dispatch_events WHERE dispatch_id=$1', [id]))[0].count).toBe(0);
    });

    it('registers a valid pickup, records the checklist in dispatch_events and is idempotent', async () => {
        const id = await pickup();
        const photoId = await insertEvidence(id, 'photo', 'https://files.test/p.jpg');
        const signatureId = await insertEvidence(id, 'signature', 'https://files.test/s.png');
        const payload = body(photoId, signatureId);

        const response = await post(`/dispatches/${id}/return-pickup`, payload);

        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({ dispatchId: id, status: 'picked_up_in_transit', checklistComplete: true });
        expect(await status(id)).toBe('picked_up_in_transit');
        const [custody] = await db.query('SELECT custody_received_at FROM dispatches WHERE dispatch_id=$1', [id]);
        expect(custody.custody_received_at).not.toBeNull();
        const [event] = await db.query('SELECT event_type, metadata FROM dispatch_events WHERE dispatch_id=$1 AND client_event_id=$2', [id, payload.eventId]);
        expect(event).toMatchObject({
            event_type: 'status_changed',
            metadata: expect.objectContaining({ kind: 'return_pickup_collection', status: 'picked_up_in_transit', checklist: complete, photoId, signatureId }),
        });

        const replay = await post(`/dispatches/${id}/return-pickup`, payload);
        expect(replay.status).toBe(200);
        expect(replay.body).toEqual(response.body);
        expect((await db.query('SELECT count(*)::int AS count FROM dispatch_events WHERE dispatch_id=$1', [id]))[0].count).toBe(1);
    });

    describe('tells CRM how the return advances (ST-299.3)', () => {
        const collect = async (id: number, extra: Record<string, unknown> = {}) => {
            const photoId = await insertEvidence(id, 'photo', 'https://files.test/p.jpg');
            const signatureId = await insertEvidence(id, 'signature', 'https://files.test/s.png');
            const payload = body(photoId, signatureId, extra);
            return { payload, response: await post(`/dispatches/${id}/return-pickup`, payload) };
        };

        it('the collection queues one picked_up update with the RMA and the pickup, and a replay queues nothing more', async () => {
            const id = await pickup();
            const { crmCaseId } = await withComplaint(id);
            const [{ source_order_ref: rmaId }] = await db.query('SELECT source_order_ref FROM dispatches WHERE dispatch_id=$1', [id]);

            const { payload, response } = await collect(id);
            const replay = await post(`/dispatches/${id}/return-pickup`, payload);

            expect(response.status).toBe(200);
            expect(replay.status).toBe(200);
            const updates = await crmUpdates(crmCaseId);
            expect(updates).toHaveLength(1);
            expect(updates[0]).toMatchObject({ record_version: 1, status: 'pending' });
            expect(updates[0].data).toMatchObject({ crmCaseId, status: 'picked_up', rmaId, pickupDispatchId: id, caseVersion: 2, recordVersion: 1 });
            expect(JSON.stringify(updates[0].data)).not.toContain('https://files.test');
            // The event of the collection is backdated to the instant of the device; the update reports that same instant.
            expect(new Date(updates[0].data['changedAt'] as string).getTime()).toBe(new Date(payload.occurredAt).getTime());
        });

        it('a pickup that does not come from a complaint queues nothing', async () => {
            const id = await pickup();

            const { response } = await collect(id);

            expect(response.status).toBe(200);
            expect(await db.query(`SELECT 1 FROM outbound_messages WHERE type = 'dispatch.delivery_complaint.updated' AND payload->'data'->>'pickupDispatchId' = $1`, [String(id)])).toHaveLength(0);
        });

        it('a collection that is refused queues nothing and spends no version', async () => {
            const id = await pickup();
            const { crmCaseId, complaintId } = await withComplaint(id);

            const refused = await post(`/dispatches/${id}/return-pickup`, body(uuidv7(), uuidv7()));

            expect(refused.status).toBe(422);
            expect(await crmUpdates(crmCaseId)).toHaveLength(0);
            expect((await db.query('SELECT outbound_record_version AS v FROM delivery_complaint_cases WHERE delivery_complaint_case_id=$1', [complaintId]))[0].v).toBe(0);
        });

        it('a pickup the driver could not complete queues pickup_failed with a generic reason, once', async () => {
            const id = await pickup();
            const { crmCaseId } = await withComplaint(id);
            const failed = statusBody('not_delivered');

            const first = await patchStatus(id, failed);
            const replay = await patchStatus(id, failed);

            expect(first.status).toBe(200);
            expect(replay.status).toBe(200);
            const updates = await crmUpdates(crmCaseId);
            expect(updates).toHaveLength(1);
            expect(updates[0].data).toMatchObject({ status: 'pickup_failed', pickupDispatchId: id, reasonCode: 'PICKUP_NOT_COLLECTED' });
        });

        it('an incident the driver reports queues pickup_failed with its coded reason, once even if repeated', async () => {
            const id = await pickup();
            const { crmCaseId } = await withComplaint(id);
            const incident = {
                incidentId: uuidv7(), reasonCode: 'INC-CUST-ABSENT', observations: 'The customer was not at the address.',
                occurredAt: new Date(Date.now() - 60_000).toISOString(), lat: gps.lat, lng: gps.lng,
                evidenceId: await insertEvidence(id, 'photo', 'https://files.test/absent.jpg'),
            };

            const first = await post(`/dispatches/${id}/incidents`, incident);
            const replay = await post(`/dispatches/${id}/incidents`, incident);

            expect(first.status).toBe(201);
            expect(replay.status).toBe(200);
            expect(await status(id)).toBe('incident');
            const updates = await crmUpdates(crmCaseId);
            expect(updates).toHaveLength(1);
            expect(updates[0].data).toMatchObject({ status: 'pickup_failed', pickupDispatchId: id, reasonCode: 'INC_CUST_ABSENT' });
            expect(new Date(updates[0].data['changedAt'] as string).getTime()).toBe(new Date(incident.occurredAt).getTime());
        });

        it('an incident on a pickup that does not come from a complaint queues nothing', async () => {
            const id = await pickup();

            const response = await post(`/dispatches/${id}/incidents`, {
                incidentId: uuidv7(), reasonCode: 'INC-CUST-ABSENT', observations: 'The customer was not at the address.',
                occurredAt: new Date(Date.now() - 60_000).toISOString(), lat: gps.lat, lng: gps.lng,
                evidenceId: await insertEvidence(id, 'photo', 'https://files.test/absent.jpg'),
            });

            expect(response.status).toBe(201);
            expect(await db.query(`SELECT 1 FROM outbound_messages WHERE type = 'dispatch.delivery_complaint.updated' AND payload->'data'->>'pickupDispatchId' = $1`, [String(id)])).toHaveLength(0);
        });

        it('starting the stop tells CRM nothing: only the collection and the failure are reported', async () => {
            const id = await pickup('out_for_delivery');
            const { crmCaseId } = await withComplaint(id);

            const started = await patchStatus(id, statusBody('in_transit'));

            expect(started.status).toBe(200);
            expect(await crmUpdates(crmCaseId)).toHaveLength(0);
        });
    });

    it('accepts an incomplete checklist when observations are given', async () => {
        const id = await pickup();
        const photoId = await insertEvidence(id, 'photo', 'https://files.test/p.jpg');
        const signatureId = await insertEvidence(id, 'signature', 'https://files.test/s.png');

        const response = await post(`/dispatches/${id}/return-pickup`, body(photoId, signatureId, {
            checklist: { ...complete, noMisuseDamage: false }, observations: 'Pantalla rayada',
        }));

        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({ status: 'picked_up_in_transit', checklistComplete: false });
        const [event] = await db.query('SELECT metadata FROM dispatch_events WHERE dispatch_id=$1', [id]);
        expect(event.metadata).toMatchObject({ observations: 'Pantalla rayada', checklistComplete: false });
    });

    it('requires a photo and a signature already uploaded for this dispatch (422)', async () => {
        const id = await pickup();
        const other = await pickup();
        const photoId = await insertEvidence(id, 'photo', 'https://files.test/p.jpg');
        const signatureId = await insertEvidence(id, 'signature', 'https://files.test/s.png');
        const foreignSignature = await insertEvidence(other, 'signature', 'https://files.test/s.png');

        const noPhoto = await post(`/dispatches/${id}/return-pickup`, body(uuidv7(), signatureId));
        expect(noPhoto.status).toBe(422);
        expect(noPhoto.body.error).toBe('RETURN_PICKUP_PHOTO_REQUIRED');

        const foreign = await post(`/dispatches/${id}/return-pickup`, body(photoId, foreignSignature));
        expect(foreign.status).toBe(422);
        expect(foreign.body.error).toBe('RETURN_PICKUP_SIGNATURE_REQUIRED');
        expect(await status(id)).toBe('in_transit');
    });

    it('blocks delivered on a pickup with 409 and leaves it in_transit', async () => {
        const id = await pickup();

        const response = await patchStatus(id, statusBody('delivered'));

        expect(response.status).toBe(409);
        expect(response.body.error).toBe('DELIVERED_NOT_ALLOWED_FOR_PICKUP');
        expect(await status(id)).toBe('in_transit');
    });

    it('rejects another type, a wrong status, another driver and a reused eventId', async () => {
        const [{ dispatch_type_id: deliveryTypeId }] = await db.query(`SELECT dispatch_type_id FROM dispatch_types WHERE name='delivery'`);
        const wrongType = await pickup();
        await db.query('UPDATE dispatches SET dispatch_type_id = $1 WHERE dispatch_id = $2', [deliveryTypeId, wrongType]);
        const typeResponse = await post(`/dispatches/${wrongType}/return-pickup`, body(uuidv7(), uuidv7()));
        expect(typeResponse.status).toBe(409);
        expect(typeResponse.body.error).toBe('DISPATCH_NOT_RETURN_PICKUP');

        const notInTransit = await pickup('out_for_delivery');
        const statusResponse = await post(`/dispatches/${notInTransit}/return-pickup`, body(uuidv7(), uuidv7()));
        expect(statusResponse.status).toBe(409);
        expect(statusResponse.body.error).toBe('DISPATCH_NOT_IN_TRANSIT');

        const mine = await pickup();
        const forbidden = await post(`/dispatches/${mine}/return-pickup`, body(uuidv7(), uuidv7()), 'foreign');
        expect(forbidden.status).toBe(403);

        const first = await pickup();
        const photoId = await insertEvidence(first, 'photo', 'https://files.test/p.jpg');
        const signatureId = await insertEvidence(first, 'signature', 'https://files.test/s.png');
        const payload = body(photoId, signatureId);
        expect((await post(`/dispatches/${first}/return-pickup`, payload)).status).toBe(200);
        const reused = await post(`/dispatches/${mine}/return-pickup`, payload);
        expect(reused.status).toBe(409);
        expect(reused.body.error).toBe('EVENT_ID_ALREADY_USED');
    });

    it('registers the arrival at the warehouse: status unchanged, told to Inventory with the return-pickup message only, idempotent', async () => {
        const id = await pickup();
        const photoId = await insertEvidence(id, 'photo', 'https://files.test/p.jpg');
        const signatureId = await insertEvidence(id, 'signature', 'https://files.test/s.png');
        expect((await post(`/dispatches/${id}/return-pickup`, body(photoId, signatureId))).status).toBe(200);
        const eventId = uuidv7();

        const response = await post(`/dispatches/${id}/arrived-at-warehouse`, arrivalBody({ eventId }));

        expect(response.status).toBe(200);
        expect(response.body.arrivedAtWarehouseAt).toBeTruthy();
        expect(await status(id)).toBe('picked_up_in_transit');
        const [{ ref }] = await db.query('SELECT source_order_ref AS ref FROM dispatches WHERE dispatch_id=$1', [id]);
        // ST-308.4: the arrival goes out as `arrived` of the return pickup, and the generic transfer message is not sent for it any more.
        const arrived = await db.query(
            `SELECT payload->'data' AS data FROM outbound_messages WHERE type = 'dispatch.return_pickup.status_changed' AND payload->'data'->>'rmaId' = $1 AND payload->'data'->>'status' = 'arrived'`, [ref],
        );
        expect(arrived).toHaveLength(1);
        expect(arrived[0].data).toMatchObject({ rmaId: ref, pickupDispatchId: id, status: 'arrived' });
        const generic = await db.query(`SELECT 1 FROM outbound_messages WHERE type = 'dispatch.transfer.status_changed' AND payload->'data'->>'salesOrderId' = $1`, [ref]);
        expect(generic).toHaveLength(0);

        const replay = await post(`/dispatches/${id}/arrived-at-warehouse`, arrivalBody({ eventId }));
        expect(replay.status).toBe(200);
        expect(replay.body).toEqual(response.body);
        const again = await post(`/dispatches/${id}/arrived-at-warehouse`, arrivalBody());
        expect(again.status).toBe(409);
        expect(again.body.error).toBe('WAREHOUSE_ARRIVAL_ALREADY_REGISTERED');
    });

    it('refuses the arrival before the pickup was collected', async () => {
        const id = await pickup();

        const response = await post(`/dispatches/${id}/arrived-at-warehouse`, arrivalBody());

        expect(response.status).toBe(409);
        expect(response.body.error).toBe('DISPATCH_NOT_PICKED_UP');
    });

    describe('arrival: accepted once, never marks the return as received (ST-306.2)', () => {
        /** A return pickup already collected from the customer, so only the arrival is missing. */
        async function collected(): Promise<number> {
            const id = await pickup();
            const photoId = await insertEvidence(id, 'photo', 'https://files.test/p.jpg');
            const signatureId = await insertEvidence(id, 'signature', 'https://files.test/s.png');
            expect((await post(`/dispatches/${id}/return-pickup`, body(photoId, signatureId))).status).toBe(200);
            return id;
        }

        /** Everything an arrival could touch, to prove a refused one changes nothing. */
        async function snapshot(id: number) {
            const [row] = await db.query(
                `SELECT ds.name AS status, d.arrived_at_warehouse_at AS arrived, d.source_order_ref AS ref,
                        (SELECT count(*)::int FROM dispatch_events e WHERE e.dispatch_id = d.dispatch_id) AS events
                   FROM dispatches d JOIN dispatch_statuses ds ON ds.dispatch_status_id = d.dispatch_status_id
                  WHERE d.dispatch_id = $1`, [id],
            );
            const [{ messages }] = await db.query(`SELECT count(*)::int AS messages FROM outbound_messages WHERE payload->'data'->>'salesOrderId' = $1`, [row.ref]);
            return { status: row.status, arrived: row.arrived, events: row.events, messages };
        }

        /** The warehouse receipt is applied by its own consumer (ES-240); here only its resulting state is needed. */
        async function confirmReceipt(id: number): Promise<void> {
            await db.query('UPDATE dispatches SET dispatch_status_id = $1 WHERE dispatch_id = $2', [statusIds.returned_to_warehouse, id]);
        }

        it('refuses the arrival of another dispatch type with 409 and leaves the dispatch untouched', async () => {
            const [{ dispatch_type_id: deliveryTypeId }] = await db.query(`SELECT dispatch_type_id FROM dispatch_types WHERE name='delivery'`);
            const id = await pickup('picked_up_in_transit');
            await db.query('UPDATE dispatches SET dispatch_type_id = $1 WHERE dispatch_id = $2', [deliveryTypeId, id]);
            const before = await snapshot(id);

            const response = await post(`/dispatches/${id}/arrived-at-warehouse`, arrivalBody());

            expect(response.status).toBe(409);
            expect(response.body.error).toBe('DISPATCH_NOT_SUPPLIER_PICKUP');
            expect(await snapshot(id)).toEqual(before);
        });

        it('leaves the dispatch untouched when the pickup was not collected yet', async () => {
            const id = await pickup();
            const before = await snapshot(id);

            const response = await post(`/dispatches/${id}/arrived-at-warehouse`, arrivalBody());

            expect(response.status).toBe(409);
            expect(response.body.error).toBe('DISPATCH_NOT_PICKED_UP');
            expect(await snapshot(id)).toEqual(before);
        });

        it('leaves the dispatch untouched on a second arrival with a new eventId', async () => {
            const id = await collected();
            expect((await post(`/dispatches/${id}/arrived-at-warehouse`, arrivalBody())).status).toBe(200);
            const arrived = await snapshot(id);

            const second = await post(`/dispatches/${id}/arrived-at-warehouse`, arrivalBody());

            expect(second.status).toBe(409);
            expect(second.body.error).toBe('WAREHOUSE_ARRIVAL_ALREADY_REGISTERED');
            expect(await snapshot(id)).toEqual(arrived);
        });

        it('leaves the dispatch untouched when the eventId was already used by the arrival of another dispatch', async () => {
            const first = await collected();
            const usedEventId = uuidv7();
            expect((await post(`/dispatches/${first}/arrived-at-warehouse`, arrivalBody({ eventId: usedEventId }))).status).toBe(200);
            const other = await collected();
            const before = await snapshot(other);

            const reused = await post(`/dispatches/${other}/arrived-at-warehouse`, arrivalBody({ eventId: usedEventId }));

            expect(reused.status).toBe(409);
            expect(reused.body.error).toBe('EVENT_ID_ALREADY_USED');
            expect(await snapshot(other)).toEqual(before);
        });

        it('leaves the dispatch untouched when another driver tries the arrival', async () => {
            const id = await collected();
            const before = await snapshot(id);

            const response = await post(`/dispatches/${id}/arrived-at-warehouse`, arrivalBody(), 'foreign');

            expect(response.status).toBe(403);
            expect(await snapshot(id)).toEqual(before);
        });

        it('keeps the return pending after the arrival and answers the same result to a replay once the receipt confirmed it', async () => {
            const id = await collected();
            const eventId = uuidv7();
            const response = await post(`/dispatches/${id}/arrived-at-warehouse`, arrivalBody({ eventId }));
            expect(response.status).toBe(200);
            expect(await status(id)).toBe('picked_up_in_transit');

            await confirmReceipt(id);
            const confirmed = await snapshot(id);
            expect(confirmed.status).toBe('returned_to_warehouse');

            const replay = await post(`/dispatches/${id}/arrived-at-warehouse`, arrivalBody({ eventId }));
            expect(replay.status).toBe(200);
            expect(replay.body).toEqual(response.body);

            const again = await post(`/dispatches/${id}/arrived-at-warehouse`, arrivalBody());
            expect(again.status).toBe(409);
            expect(again.body.error).toBe('DISPATCH_NOT_PICKED_UP');
            expect(await snapshot(id)).toEqual(confirmed);
        });

        it('answers the same result to two simultaneous arrivals with the same eventId and records one event', async () => {
            const id = await collected();
            const eventId = uuidv7();

            const responses = await Promise.all([
                post(`/dispatches/${id}/arrived-at-warehouse`, arrivalBody({ eventId })),
                post(`/dispatches/${id}/arrived-at-warehouse`, arrivalBody({ eventId })),
            ]);

            expect(responses.map((response) => response.status)).toEqual([200, 200]);
            expect(responses[0].body).toEqual(responses[1].body);
            expect((await db.query(`SELECT count(*)::int AS count FROM dispatch_events WHERE dispatch_id = $1 AND metadata->>'kind' = 'warehouse_arrival'`, [id]))[0].count).toBe(1);
            expect(await status(id)).toBe('picked_up_in_transit');
        });

        it('accepts only one of two simultaneous arrivals with different eventIds', async () => {
            const id = await collected();

            const responses = await Promise.all([
                post(`/dispatches/${id}/arrived-at-warehouse`, arrivalBody()),
                post(`/dispatches/${id}/arrived-at-warehouse`, arrivalBody()),
            ]);

            expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
            expect(responses.find((response) => response.status === 409)!.body.error).toBe('WAREHOUSE_ARRIVAL_ALREADY_REGISTERED');
            expect((await db.query(`SELECT count(*)::int AS count FROM dispatch_events WHERE dispatch_id = $1 AND metadata->>'kind' = 'warehouse_arrival'`, [id]))[0].count).toBe(1);
            expect(await status(id)).toBe('picked_up_in_transit');
        });
    });
});
