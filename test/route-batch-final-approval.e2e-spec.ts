import { EventEmitter2 } from '@nestjs/event-emitter';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';
import { AppModule } from '../src/app.module.js';
import { AppConfig } from '../src/config/services/app.config.js';
import { HttpExceptionFilter } from '../src/shared/filters/index.js';
import { hashPassword } from '../src/shared/utils/crypto.util.js';
import { ROUTE_ASSIGNED_EVENT } from '../src/modules/dispatch/route-batches/events/route-assigned.event.js';
import { withEventPurge } from './helpers/purge-append-only-events.js';

describe('POST /route-batches/:id/approve-final (e2e)', () => {
  let app: INestApplication;
  let db: DataSource;
  let prefix: string;
  let coordinatorId: number;
  let driverId: number;
  let coordinatorToken: string;
  const run = Date.now().toString(36);
  const userNames = [`st512_%_${run}`];
  const sourceRefs: string[] = [];
  const batchIds: number[] = [];
  const vehicleIds: number[] = [];
  const userIds: number[] = [];
  let emitted: ReturnType<typeof vi.spyOn>;
  let fixtureCount = 0;

  const http = () => request(app.getHttpServer());
  const api = (path: string) => `/${prefix}${path}`;
  const auth = { get authorization() { return `Bearer ${coordinatorToken}`; } };

  beforeAll(async () => {
    const moduleRef: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    prefix = app.get(AppConfig).apiPrefix;
    app.setGlobalPrefix(prefix);
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true, transformOptions: { enableImplicitConversion: false } }));
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.init();
    db = moduleRef.get(DataSource);
    emitted = vi.spyOn(moduleRef.get(EventEmitter2), 'emit');

    const [{ role_id: coordinatorRoleId }] = await db.query(`SELECT role_id FROM roles WHERE name = 'coordinator'`);
    const [{ role_id: driverRoleId }] = await db.query(`SELECT role_id FROM roles WHERE name = 'driver'`);
    const passwordHash = await hashPassword('E2eTest1234');
    const users = await db.query(
      `INSERT INTO users (role_id, full_name, username, password_hash, active, requires_pwd_change)
       VALUES ($1, $2, $3, $4, TRUE, FALSE), ($5, $6, $7, $4, TRUE, FALSE)
       RETURNING user_id, username`,
      [coordinatorRoleId, `ST512 coordinator ${run}`, `st512_coordinator_${run}`, passwordHash, driverRoleId, `ST512 driver ${run}`, `st512_driver_${run}`],
    );
    coordinatorId = Number(users[0].user_id);
    driverId = Number(users[1].user_id);
    userIds.push(coordinatorId, driverId);
    coordinatorToken = (await http().post(api('/auth/login')).send({ username: users[0].username, password: 'E2eTest1234' })).body.accessToken;
  });

  afterAll(async () => {
    if (db) {
      await withEventPurge(db, { dispatchRefs: sourceRefs.map((ref) => `${ref}%`), routeBatchIds: batchIds, userNames }, async (manager) => {
        await manager.query(`DELETE FROM outbound_messages WHERE crm_case_id LIKE $1`, [`CRM-ST512-${run}-%`]);
        await manager.query(`DELETE FROM delivery_complaint_cases WHERE crm_case_id LIKE $1`, [`CRM-ST512-${run}-%`]);
        await manager.query(`DELETE FROM dispatches WHERE source_order_ref LIKE ANY($1::text[])`, [sourceRefs.map((ref) => `${ref}%`)]);
        await manager.query(`DELETE FROM route_batches WHERE route_batch_id = ANY($1::int[])`, [batchIds]);
        await manager.query(`DELETE FROM vehicles WHERE vehicle_id = ANY($1::int[])`, [vehicleIds]);
        await manager.query(`DELETE FROM users WHERE user_id = ANY($1::int[])`, [userIds]);
      });
    }
    await app?.close();
  });

  async function fixture(options: { capacityKg?: number; status?: string } = {}) {
    const [{ vehicle_status_id: activeVehicleStatusId }] = await db.query(`SELECT vehicle_status_id FROM vehicle_statuses WHERE name = 'active'`);
    const [{ dispatch_type_id: deliveryTypeId }] = await db.query(`SELECT dispatch_type_id FROM dispatch_types WHERE name = 'delivery'`);
    const [{ dispatch_status_id: scheduledStatusId }] = await db.query(`SELECT dispatch_status_id FROM dispatch_statuses WHERE name = 'scheduled'`);
    const [{ vehicle_id: vehicleId }] = await db.query(
      `INSERT INTO vehicles (vehicle_status_id, type, model, plate, capacity_kg, capacity_m3)
       VALUES ($1, 'van', 'ST512 e2e', $2, $3, 10) RETURNING vehicle_id`,
      [activeVehicleStatusId, `S${run.slice(-5)}${vehicleIds.length}`, options.capacityKg ?? 100],
    );
    vehicleIds.push(Number(vehicleId));
    const shiftDate = `2026-10-${String(20 + fixtureCount++).padStart(2, '0')}`;
    const [{ route_batch_id: routeBatchId }] = await db.query(
      `INSERT INTO route_batches (status, version, proposed_driver_id, vehicle_id, shift_date)
       VALUES ($1, 4, $2, $3, $4) RETURNING route_batch_id`,
      [options.status ?? 'pending_final_review', driverId, vehicleId, shiftDate],
    );
    batchIds.push(Number(routeBatchId));
    const sourceOrderRef = `ST512-${run}-${sourceRefs.length}`;
    sourceRefs.push(sourceOrderRef);
    const [{ dispatch_id: dispatchId }] = await db.query(
      `INSERT INTO dispatches (dispatch_type_id, dispatch_status_id, route_batch_id, sequence_order,
          source_order_ref, delivery_address, delivery_latitude, delivery_longitude, scheduled_window_start, scheduled_window_end)
       VALUES ($1, $2, $3, 1, $4, 'Test destination', -16.5, -68.1, '2026-10-20T13:00:00Z', '2026-10-20T15:00:00Z')
       RETURNING dispatch_id`,
      [deliveryTypeId, scheduledStatusId, routeBatchId, sourceOrderRef],
    );
    await db.query(
      `INSERT INTO dispatch_packages (dispatch_id, external_package_id, length_cm, width_cm, height_cm, gross_weight_kg)
       VALUES ($1, $2, 20, 20, 20, 5)`,
      [dispatchId, `${sourceOrderRef}-package`],
    );
    return { routeBatchId: Number(routeBatchId), dispatchId: Number(dispatchId), vehicleId: Number(vehicleId), sourceOrderRef, shiftDate };
  }

  function requestBody(dispatchId: number) {
    return { version: 4, dispatches: [{ dispatchId, version: 0 }] };
  }

  it('confirms the whole batch and dispatch, records audit events, then emits route.assigned', async () => {
    const { routeBatchId, dispatchId, vehicleId } = await fixture();
    const response = await http().post(api(`/route-batches/${routeBatchId}/approve-final`))
      .set('Authorization', auth.authorization)
      .send(requestBody(dispatchId));

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ routeBatchId, version: 5, driverId, vehicleId, dispatchIds: [dispatchId] });
    const batchRows = await db.query(`SELECT status, version, driver_id, vehicle_id FROM route_batches WHERE route_batch_id = $1`, [routeBatchId]);
    expect(batchRows[0]).toMatchObject({ status: 'confirmed', version: 5, driver_id: driverId, vehicle_id: vehicleId });
    const dispatchRows = await db.query(
      `SELECT s.name AS status, d.version FROM dispatches d JOIN dispatch_statuses s USING (dispatch_status_id) WHERE d.dispatch_id = $1`,
      [dispatchId],
    );
    expect(dispatchRows[0]).toMatchObject({ status: 'assigned', version: 1 });
    expect(await db.query(`SELECT event_type FROM route_batch_events WHERE route_batch_id = $1`, [routeBatchId]))
      .toEqual(expect.arrayContaining([expect.objectContaining({ event_type: 'final_approved' })]));
    expect(await db.query(`SELECT event_type FROM dispatch_events WHERE dispatch_id = $1`, [dispatchId]))
      .toEqual(expect.arrayContaining([expect.objectContaining({ event_type: 'assigned' })]));
    expect(emitted).toHaveBeenCalledWith(ROUTE_ASSIGNED_EVENT, {
      routeId: routeBatchId,
      driverId,
      vehicleId,
      dispatchIds: [dispatchId],
      dispatches: [{ dispatchId, priority: 'normal' }],
      zoneName: 'Zona sin especificar',
      version: 5,
    });
    // ST-302.2: the approved route is frozen, with the version it just reached and its stops still to leave.
    const manifests = await db.query(
      `SELECT route_manifest_id, manifest_version, kind, route_version, vehicle_id, driver_id FROM route_manifests WHERE route_batch_id = $1`,
      [routeBatchId],
    );
    expect(manifests).toHaveLength(1);
    expect(manifests[0]).toMatchObject({ manifest_version: 1, kind: 'confirmed', route_version: 5, vehicle_id: vehicleId, driver_id: driverId });
    const stops = await db.query(`SELECT dispatch_id, stop_state, exclusion_code FROM route_manifest_stops WHERE route_manifest_id = $1`, [manifests[0].route_manifest_id]);
    expect(stops).toEqual([{ dispatch_id: dispatchId, stop_state: 'planned', exclusion_code: null }]);
  });

  it('accepts a pickup_scheduled customer pickup with no registered packages, moving it to assigned', async () => {
    const [{ vehicle_status_id: activeVehicleStatusId }] = await db.query(`SELECT vehicle_status_id FROM vehicle_statuses WHERE name = 'active'`);
    const [{ dispatch_type_id: pickupTypeId }] = await db.query(`SELECT dispatch_type_id FROM dispatch_types WHERE name = 'warehouse_return_pickup'`);
    const [{ dispatch_status_id: pickupScheduledId }] = await db.query(`SELECT dispatch_status_id FROM dispatch_statuses WHERE name = 'pickup_scheduled'`);
    const [{ vehicle_id: vehicleId }] = await db.query(
      `INSERT INTO vehicles (vehicle_status_id, type, model, plate, capacity_kg, capacity_m3)
       VALUES ($1, 'van', 'ST512 e2e pickup', $2, 100, 10) RETURNING vehicle_id`,
      [activeVehicleStatusId, `SP${run.slice(-5)}${vehicleIds.length}`],
    );
    vehicleIds.push(Number(vehicleId));
    const shiftDate = `2026-10-${String(20 + fixtureCount++).padStart(2, '0')}`;
    const [{ route_batch_id: routeBatchId }] = await db.query(
      `INSERT INTO route_batches (status, version, proposed_driver_id, vehicle_id, shift_date)
       VALUES ('pending_final_review', 4, $1, $2, $3) RETURNING route_batch_id`,
      [driverId, vehicleId, shiftDate],
    );
    batchIds.push(Number(routeBatchId));
    const sourceOrderRef = `ST512-${run}-${sourceRefs.length}`;
    sourceRefs.push(sourceOrderRef);
    const [{ dispatch_id: dispatchId }] = await db.query(
      `INSERT INTO dispatches (dispatch_type_id, dispatch_status_id, route_batch_id, sequence_order,
          source_order_ref, delivery_address, delivery_latitude, delivery_longitude, scheduled_window_start, scheduled_window_end)
       VALUES ($1, $2, $3, 1, $4, 'Customer home address', -16.5, -68.1, '2026-10-20T13:00:00Z', '2026-10-20T15:00:00Z')
       RETURNING dispatch_id`,
      [pickupTypeId, pickupScheduledId, routeBatchId, sourceOrderRef],
    );
    // No dispatch_packages row for this pickup — only its estimate, never registered boxes.

    const response = await http().post(api(`/route-batches/${routeBatchId}/approve-final`))
      .set('Authorization', auth.authorization).send(requestBody(Number(dispatchId)));

    expect(response.status).toBe(200);
    const dispatchRows = await db.query(
      `SELECT s.name AS status, d.version FROM dispatches d JOIN dispatch_statuses s USING (dispatch_status_id) WHERE d.dispatch_id = $1`,
      [dispatchId],
    );
    expect(dispatchRows[0]).toMatchObject({ status: 'assigned', version: 1 });
  });

  describe('return pickups of a complaint (ST-299.3)', () => {
    /** A batch in final review with one customer pickup; with `complaint`, the pickup belongs to an approved RMA of a case. */
    async function pickupBatch(options: { complaint: boolean; capacityKg?: number }) {
      const [{ vehicle_status_id: activeVehicleStatusId }] = await db.query(`SELECT vehicle_status_id FROM vehicle_statuses WHERE name = 'active'`);
      const [{ dispatch_type_id: pickupTypeId }] = await db.query(`SELECT dispatch_type_id FROM dispatch_types WHERE name = 'warehouse_return_pickup'`);
      const [{ dispatch_status_id: pickupScheduledId }] = await db.query(`SELECT dispatch_status_id FROM dispatch_statuses WHERE name = 'pickup_scheduled'`);
      const [{ vehicle_id: vehicleId }] = await db.query(
        `INSERT INTO vehicles (vehicle_status_id, type, model, plate, capacity_kg, capacity_m3)
         VALUES ($1, 'van', 'ST299 e2e pickup', $2, $3, 10) RETURNING vehicle_id`,
        [activeVehicleStatusId, `CP${run.slice(-5)}${vehicleIds.length}`, options.capacityKg ?? 100],
      );
      vehicleIds.push(Number(vehicleId));
      const shiftDate = `2026-10-${String(20 + fixtureCount++).padStart(2, '0')}`;
      const [{ route_batch_id: routeBatchId }] = await db.query(
        `INSERT INTO route_batches (status, version, proposed_driver_id, vehicle_id, shift_date)
         VALUES ('pending_final_review', 4, $1, $2, $3) RETURNING route_batch_id`,
        [driverId, vehicleId, shiftDate],
      );
      batchIds.push(Number(routeBatchId));
      const sourceOrderRef = `ST512-${run}-${sourceRefs.length}`;
      sourceRefs.push(sourceOrderRef);
      const [{ dispatch_id: dispatchId }] = await db.query(
        `INSERT INTO dispatches (dispatch_type_id, dispatch_status_id, route_batch_id, sequence_order,
            source_order_ref, delivery_address, delivery_latitude, delivery_longitude, scheduled_window_start, scheduled_window_end)
         VALUES ($1, $2, $3, 1, $4, 'Customer home address', -16.5, -68.1, '2026-10-20T13:00:00Z', '2026-10-20T15:00:00Z')
         RETURNING dispatch_id`,
        [pickupTypeId, pickupScheduledId, routeBatchId, sourceOrderRef],
      );
      const crmCaseId = `CRM-${sourceOrderRef}`;
      let complaintId: number | null = null;
      if (options.complaint) {
        [{ delivery_complaint_case_id: complaintId }] = await db.query(
          `INSERT INTO delivery_complaint_cases (
              message_id, source, crm_case_id, case_version, dispatch_id, reason_code, affected_items, opened_at,
              investigation_status, assigned_user_id, assigned_at, investigation_started_at, verdict, decision_reason,
              decided_by_user_id, decided_at, authorization_request_id, rma_id, authorization_status, authorization_decided_at
           ) VALUES (gen_random_uuid(), 'crm', $1, 2, $2, 'DAMAGED_ITEM', '[{"itemCode":"SKU-1","quantity":1}]'::jsonb, NOW(),
              'decided', $3, NOW(), NOW(), 'request_RMA', 'confirmed damage', $3, NOW(), $5, $4, 'approved', NOW())
           RETURNING delivery_complaint_case_id`,
          [crmCaseId, dispatchId, driverId, sourceOrderRef, uuidv7()],
        );
      }
      return { routeBatchId: Number(routeBatchId), dispatchId: Number(dispatchId), sourceOrderRef, crmCaseId, complaintId };
    }
    const crmUpdates = (crmCaseId: string) => db.query(
      `SELECT record_version, status, payload->'data' AS data FROM outbound_messages
        WHERE type = 'dispatch.delivery_complaint.updated' AND crm_case_id = $1 ORDER BY record_version`,
      [crmCaseId],
    ) as Promise<{ record_version: number; status: string; data: Record<string, unknown> }[]>;
    const approve = (fx: { routeBatchId: number; dispatchId: number }) =>
      http().post(api(`/route-batches/${fx.routeBatchId}/approve-final`)).set('Authorization', auth.authorization).send(requestBody(fx.dispatchId));

    it('queues one pickup_planned update with the RMA and the pickup when the route is confirmed', async () => {
      const fx = await pickupBatch({ complaint: true });

      const response = await approve(fx);

      expect(response.status).toBe(200);
      const updates = await crmUpdates(fx.crmCaseId);
      expect(updates).toHaveLength(1);
      expect(updates[0]).toMatchObject({ record_version: 1, status: 'pending' });
      expect(updates[0].data).toMatchObject({
        crmCaseId: fx.crmCaseId, status: 'pickup_planned', rmaId: fx.sourceOrderRef, pickupDispatchId: fx.dispatchId, caseVersion: 2, recordVersion: 1,
      });
      expect(updates[0].data).not.toHaveProperty('reasonCode');
    });

    it('does not repeat it: a second approval of the same route is refused and queues nothing', async () => {
      const fx = await pickupBatch({ complaint: true });
      await approve(fx);

      const again = await approve(fx);

      expect(again.status).toBe(409);
      expect(await crmUpdates(fx.crmCaseId)).toHaveLength(1);
    });

    it('queues nothing for a pickup that does not come from a complaint', async () => {
      const fx = await pickupBatch({ complaint: false });

      const response = await approve(fx);

      expect(response.status).toBe(200);
      expect(await crmUpdates(fx.crmCaseId)).toHaveLength(0);
    });

    it('queues nothing, and spends no version, when the approval is refused', async () => {
      const fx = await pickupBatch({ complaint: true, capacityKg: 0.0001 });
      await db.query(`UPDATE dispatches SET estimated_weight_kg = 50 WHERE dispatch_id = $1`, [fx.dispatchId]);

      const response = await approve(fx);

      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(await crmUpdates(fx.crmCaseId)).toHaveLength(0);
      expect((await db.query(`SELECT outbound_record_version AS v FROM delivery_complaint_cases WHERE delivery_complaint_case_id = $1`, [fx.complaintId]))[0].v).toBe(0);
    });
  });

  it('rejects a load above capacity without changing the batch', async () => {
    const { routeBatchId, dispatchId } = await fixture({ capacityKg: 1 });
    const response = await http().post(api(`/route-batches/${routeBatchId}/approve-final`))
      .set('Authorization', auth.authorization).send(requestBody(dispatchId));

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('ROUTE_CAPACITY_EXCEEDED');
    const [{ status }] = await db.query(`SELECT status FROM route_batches WHERE route_batch_id = $1`, [routeBatchId]);
    expect(status).toBe('pending_final_review');
  });

  it('allows only one of two concurrent approvals with the same expected versions', async () => {
    const { routeBatchId, dispatchId } = await fixture();
    const send = () => http().post(api(`/route-batches/${routeBatchId}/approve-final`))
      .set('Authorization', auth.authorization).send(requestBody(dispatchId));
    const responses = await Promise.all([send(), send()]);

    expect(responses.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(responses.find(({ status }) => status === 409)?.body.error).toBe('ROUTE_BATCH_VERSION_CONFLICT');
    const [{ count }] = await db.query(`SELECT COUNT(*)::int AS count FROM route_batch_events WHERE route_batch_id = $1 AND event_type = 'final_approved'`, [routeBatchId]);
    expect(count).toBe(1);
  });

  it('rejects an inactive vehicle', async () => {
    const { routeBatchId, dispatchId, vehicleId } = await fixture();
    const [{ vehicle_status_id: maintenanceId }] = await db.query(`SELECT vehicle_status_id FROM vehicle_statuses WHERE name = 'maintenance'`);
    await db.query(`UPDATE vehicles SET vehicle_status_id = $2 WHERE vehicle_id = $1`, [vehicleId, maintenanceId]);
    const response = await http().post(api(`/route-batches/${routeBatchId}/approve-final`))
      .set('Authorization', auth.authorization).send(requestBody(dispatchId));

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('ROUTE_BATCH_VEHICLE_NOT_ACTIVE');
  });

  it('rejects a driver already assigned to another route that day', async () => {
    const { routeBatchId, dispatchId, shiftDate } = await fixture();
    const [{ active_vehicle_status_id: activeVehicleStatusId }] = await db.query(
      `SELECT vehicle_status_id AS active_vehicle_status_id FROM vehicle_statuses WHERE name = 'active'`,
    );
    const [{ vehicle_id: otherVehicleId }] = await db.query(
      `INSERT INTO vehicles (vehicle_status_id, type, model, plate, capacity_kg, capacity_m3)
       VALUES ($1, 'van', 'ST512 busy e2e', $2, 100, 10) RETURNING vehicle_id`,
      [activeVehicleStatusId, `B${run.slice(-5)}${vehicleIds.length}`],
    );
    vehicleIds.push(Number(otherVehicleId));
    const [{ route_batch_id: otherBatchId }] = await db.query(
      `INSERT INTO route_batches (status, driver_id, vehicle_id, shift_date)
       VALUES ('confirmed', $1, $2, $3) RETURNING route_batch_id`,
      [driverId, otherVehicleId, shiftDate],
    );
    batchIds.push(Number(otherBatchId));
    const response = await http().post(api(`/route-batches/${routeBatchId}/approve-final`))
      .set('Authorization', auth.authorization).send(requestBody(dispatchId));

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('ROUTE_BATCH_DRIVER_NOT_AVAILABLE');
  });

  it('rejects a batch that has not entered final review', async () => {
    const { routeBatchId, dispatchId } = await fixture({ status: 'provisional' });
    const response = await http().post(api(`/route-batches/${routeBatchId}/approve-final`))
      .set('Authorization', auth.authorization).send(requestBody(dispatchId));

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('ROUTE_BATCH_NOT_PENDING_FINAL_REVIEW');
  });
});
