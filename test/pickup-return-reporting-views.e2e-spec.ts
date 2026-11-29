// ST-387.1 (ES-387) — las vistas de citas de proveedor y de devoluciones leen lo que el backend realmente guarda.
//
// Las vistas viven en delivery-dispatch-db y dependen de las claves de `dispatch_events.metadata`: aquí los hechos
// los producen las operaciones reales (endpoints y consumidores por el bus en memoria) contra una base real, y se
// comprueba lo que las vistas devuelven. Todo lleva un prefijo por corrida y se borra.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module.js';
import { AppConfig } from '../src/config/services/app.config.js';
import { generateMessageId } from '../src/plugins/messaging/envelope/uuid-v7.js';
import { MessageBus } from '../src/plugins/messaging/message-bus.port.js';
import { HttpExceptionFilter } from '../src/shared/filters/index.js';
import { hashPassword } from '../src/shared/utils/crypto.util.js';
import { withEventPurge } from './helpers/purge-append-only-events.js';

describe('Vistas de citas de proveedor y devoluciones (e2e, ST-387.1)', () => {
    let app: INestApplication;
    let db: DataSource;
    let bus: MessageBus;
    let prefix: string;
    let token: string;
    let warehouse: { warehouse_id: number; code: string; reception_start_time: string };
    let vehicleId: number;
    let incidentReasonId: number;
    let rescheduleReasonId: number;
    const run = Date.now().toString(36).toUpperCase();
    const tag = `PV${run}`;
    const receiptIds: string[] = [];

    /** A slot of half an hour at the start of the reception hours, `offset` days after a far Tuesday. */
    const slot = (offset: number) => {
        const [hour, minute] = warehouse.reception_start_time.split(':').map(Number);
        const start = new Date(Date.UTC(2030, 0, 15 + offset, hour + 4, minute));
        return { windowStart: start.toISOString(), windowEnd: new Date(start.getTime() + 30 * 60_000).toISOString() };
    };

    const publish = async (type: string, source: 'inventory' | 'procurement', schemaVersion: number, data: Record<string, unknown>) => {
        await bus.publish(type, { messageId: generateMessageId(), type, schemaVersion, source, occurredAt: new Date().toISOString(), data });
    };
    const post = (path: string, body: object) =>
        request(app.getHttpServer()).post(`/${prefix}${path}`).set({ Authorization: `Bearer ${token}` }).send(body);

    const appointment = async (dispatchId: number) =>
        (await db.query(`SELECT * FROM supplier_pickup_measured_appointments WHERE dispatch_id = $1`, [dispatchId]))[0];
    const cycle = async (rmaId: string) => (await db.query(`SELECT * FROM rma_return_cycles WHERE rma_id = $1`, [rmaId]))[0];

    /** A supplier pickup the way its intake leaves it: pending, with the supplier's availability as window. */
    const pendingSupplierPickup = async (name: string) => {
        const purchaseOrderId = `${tag}-${name}`;
        const [{ dispatch_id }] = await db.query(
            `INSERT INTO dispatches (dispatch_type_id, dispatch_status_id, source_order_ref, delivery_address, destination_warehouse_id,
                    estimated_weight_kg, estimated_volume_m3, scheduled_window_start, scheduled_window_end)
             VALUES ((SELECT dispatch_type_id FROM dispatch_types WHERE name = 'supplier_pickup'),
                    (SELECT dispatch_status_id FROM dispatch_statuses WHERE name = 'pending'),
                    $1, 'Planta e2e', $2, 100, 1, '2030-01-15T04:00:00Z', '2030-01-16T03:00:00Z') RETURNING dispatch_id`,
            [purchaseOrderId, warehouse.warehouse_id],
        );
        return { dispatchId: Number(dispatch_id), purchaseOrderId };
    };
    const schedule = async (dispatchId: number, offset: number) => {
        const res = await post(`/dispatches/${dispatchId}/pickup-schedule`, { vehicleId, ...slot(offset) });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
    };

    /** An approved RMA pickup, created by Inventory's message (version 1: it does not come from a complaint). */
    const approvedRma = async (name: string, approvedAt = '2026-10-12T10:58:30.000Z') => {
        const rmaId = `${tag}-${name}`;
        const data = {
            rmaId, salesOrderId: `${tag}-SO-${name}`, recordVersion: 1, updatedAt: approvedAt, approvedAt, warehouseId: warehouse.code,
            contact: { name: 'Cliente e2e', phone: '+59171234567' },
            pickupAddress: { line: 'Calle e2e 123', location: { latitude: -16.5421, longitude: -68.0802 } },
            returnReason: 'Prueba e2e',
            packages: [{ packageId: `${rmaId}-PKG`, lengthCm: 40, widthCm: 30, heightCm: 25, grossWeightKg: 6.4 }],
        };
        await publish('inventory.return.requested', 'inventory', 1, data);
        const [row] = await db.query(`SELECT dispatch_id, tracking_code FROM dispatches WHERE source_order_ref = $1`, [rmaId]);
        expect(row, `the pickup of ${rmaId}`).toBeDefined();
        return { rmaId, dispatchId: Number(row.dispatch_id), data };
    };

    const receipt = async (rmaId: string, receiptId: string, recordVersion: number, result: string, receivedAt: string) => {
        if (!receiptIds.includes(receiptId)) receiptIds.push(receiptId);
        await publish('inventory.receipt.confirmed', 'inventory', 1, {
            receiptId, recordVersion, updatedAt: receivedAt, receivedAt, warehouseId: warehouse.code,
            referenceType: 'rma', referenceId: rmaId, result,
            items: [{ itemId: 'SKU-E2E', expectedQuantity: 1, acceptedQuantity: result === 'complete' ? 1 : 0, ...(result !== 'complete' && { missingQuantity: 1 }) }],
        });
    };
    /** What the driver's collection leaves, without building a whole route for it. */
    const collected = async (dispatchId: number) => await db.query(
        `UPDATE dispatches SET dispatch_status_id = (SELECT dispatch_status_id FROM dispatch_statuses WHERE name = 'picked_up_in_transit'),
                custody_received_at = '2026-10-14T15:30:00Z', tracking_code = COALESCE(tracking_code, next_tracking_code())
          WHERE dispatch_id = $1`, [dispatchId]);

    beforeAll(async () => {
        const moduleRef: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
        app = moduleRef.createNestApplication();
        prefix = app.get(AppConfig).apiPrefix;
        app.setGlobalPrefix(prefix);
        app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true, transformOptions: { enableImplicitConversion: false } }));
        app.useGlobalFilters(new HttpExceptionFilter());
        await app.init();
        db = moduleRef.get(DataSource);
        bus = moduleRef.get(MessageBus);

        const username = `e2e_pv_${run}`;
        await db.query(
            `INSERT INTO users (role_id, full_name, username, password_hash, requires_pwd_change)
             VALUES ((SELECT role_id FROM roles WHERE name = 'coordinator'), $1, $1, $2, false)`,
            [username, await hashPassword('E2eTest1234')],
        );
        token = (await request(app.getHttpServer()).post(`/${prefix}/auth/login`).send({ username, password: 'E2eTest1234' })).body.accessToken;
        [warehouse] = await db.query(`SELECT warehouse_id, code, reception_start_time FROM warehouses WHERE active AND deleted_at IS NULL ORDER BY warehouse_id LIMIT 1`);
        [{ incident_reason_id: incidentReasonId }] = await db.query(`SELECT incident_reason_id FROM incident_reasons WHERE active AND deleted_at IS NULL ORDER BY incident_reason_id LIMIT 1`);
        [{ reschedule_reason_id: rescheduleReasonId }] = await db.query(`SELECT reschedule_reason_id FROM reschedule_reasons WHERE active AND deleted_at IS NULL ORDER BY reschedule_reason_id LIMIT 1`);
        [{ vehicle_id: vehicleId }] = await db.query(
            `INSERT INTO vehicles (vehicle_status_id, type, model, plate, capacity_kg, capacity_m3)
             VALUES ((SELECT vehicle_status_id FROM vehicle_statuses WHERE name = 'active'), 'truck', $1, $2, 5000, 20) RETURNING vehicle_id`,
            [tag, tag.slice(-10)],
        );
    });

    afterAll(async () => {
        if (db?.isInitialized) {
            await withEventPurge(db, { dispatchRefs: [`${tag}%`], userNames: [`e2e_pv_${run}`] }, async (manager) => {
                // A receipt with differences raises an operational alert; deleting its dispatch would only unlink it.
                await manager.query(`DELETE FROM operational_alerts WHERE dispatch_id IN (SELECT dispatch_id FROM dispatches WHERE source_order_ref LIKE $1)`, [`${tag}%`]);
                await manager.query(`DELETE FROM warehouse_receipts WHERE receipt_id = ANY($1::text[])`, [receiptIds]);
                await manager.query(`DELETE FROM outbound_messages WHERE payload::text LIKE $1`, [`%${tag}%`]);
                await manager.query(`DELETE FROM dispatch_incidents WHERE dispatch_id IN (SELECT dispatch_id FROM dispatches WHERE source_order_ref LIKE $1)`, [`${tag}%`]);
                await manager.query(`DELETE FROM rma_sync_states WHERE rma_id LIKE $1`, [`${tag}%`]);
                await manager.query(`DELETE FROM dispatches WHERE source_order_ref LIKE $1`, [`${tag}%`]);
                await manager.query(`DELETE FROM vehicles WHERE model = $1`, [tag]);
                await manager.query(`DELETE FROM users WHERE username = $1`, [`e2e_pv_${run}`]);
            });
        }
        await app?.close();
    });

    it('una cita programada y reagendada antes de vencer se mide con la nueva', async () => {
        const { dispatchId, purchaseOrderId } = await pendingSupplierPickup('OC1');
        expect(await appointment(dispatchId), 'the availability of the supplier is not an appointment').toBeUndefined();

        await schedule(dispatchId, 0);
        const res = await post(`/dispatches/${dispatchId}/pickup-reschedule`, { incidentReasonId, rescheduleReasonId, ...slot(1) });
        expect(res.status, JSON.stringify(res.body)).toBe(200);

        const row = await appointment(dispatchId);
        expect(row).toMatchObject({
            purchase_order_ref: purchaseOrderId, source: 'rescheduled', appointment_count: 2, replaced_after_expiry: false,
            has_reconstructed_versions: false, picked_up_at: null, cancelled_at: null, excluded_by_cancellation: false,
        });
        expect(row.window_end.toISOString()).toBe(slot(1).windowEnd);
        const versions = await db.query(`SELECT source, window_end FROM supplier_pickup_appointment_versions WHERE dispatch_id = $1 ORDER BY position`, [dispatchId]);
        expect(versions.map((v: any) => [v.source, v.window_end.toISOString()])).toEqual([['scheduled', slot(0).windowEnd], ['rescheduled', slot(1).windowEnd]]);
    });

    it('la cancelación de Compras antes de vencer excluye la cita, con la hora que informa Compras', async () => {
        const { dispatchId, purchaseOrderId } = await pendingSupplierPickup('OC2');
        await schedule(dispatchId, 0);

        await publish('procurement.pickup.cancelled', 'procurement', 1, {
            purchaseOrderId, recordVersion: 2, updatedAt: '2026-10-10T15:20:00.000Z', cancelledAt: '2026-10-10T15:19:40.000Z', reason: 'Anulada',
        });

        const row = await appointment(dispatchId);
        expect(row.excluded_by_cancellation).toBe(true);
        expect(row.cancelled_at.toISOString()).toBe('2026-10-10T15:19:40.000Z');
    });

    it('una devolución abierta tiene aprobación y ninguna fecha inventada', async () => {
        const { rmaId, dispatchId } = await approvedRma('RMA1');

        const row = await cycle(rmaId);
        expect(row).toMatchObject({
            pickup_dispatch_id: dispatchId, picked_up_at: null, received_at: null, received_result: null, receipt_count: 0,
            crm_case_id: null, cancelled_at: null, cancel_requested_at: null,
        });
        expect(row.approved_at.toISOString()).toBe('2026-10-12T10:58:30.000Z');
    });

    it('una versión nueva del RMA no mueve la primera aprobación', async () => {
        const { rmaId, data } = await approvedRma('RMA2');

        await publish('inventory.return.requested', 'inventory', 1, {
            ...data, recordVersion: 2, updatedAt: '2026-10-13T09:00:00.000Z', approvedAt: '2026-10-13T09:00:00.000Z', returnReason: 'Dato corregido',
        });

        expect((await cycle(rmaId)).approved_at.toISOString()).toBe('2026-10-12T10:58:30.000Z');
    });

    it('la recepción con diferencias cuenta, y su corrección no mueve la fecha ni el primer resultado', async () => {
        const { rmaId, dispatchId } = await approvedRma('RMA3');
        await collected(dispatchId);

        await receipt(rmaId, `${tag}-REC3`, 1, 'with_differences', '2026-10-15T16:40:00.000Z');
        await receipt(rmaId, `${tag}-REC3`, 2, 'complete', '2026-10-17T10:00:00.000Z');

        const row = await cycle(rmaId);
        expect(row).toMatchObject({
            received_result: 'with_differences', received_status: 'applied', current_result: 'complete', receipt_corrected: true, receipt_count: 1,
        });
        expect(row.received_at.toISOString()).toBe('2026-10-15T16:40:00.000Z');
        expect(row.picked_up_at.toISOString()).toBe('2026-10-14T15:30:00.000Z');
    });

    it('una recepción que llega antes de que el recojo conste como recogido cuenta como recepción física', async () => {
        const { rmaId } = await approvedRma('RMA4');

        await receipt(rmaId, `${tag}-REC4`, 1, 'complete', '2026-10-15T08:00:00.000Z');

        const row = await cycle(rmaId);
        expect(row).toMatchObject({ received_status: 'orphan', received_result: 'complete', picked_up_at: null });
        expect(row.received_at.toISOString()).toBe('2026-10-15T08:00:00.000Z');
    });

    it('una recepción de un RMA sin aprobación queda visible sin inventar el inicio', async () => {
        const rmaId = `${tag}-RMA-SIN`;

        await receipt(rmaId, `${tag}-REC5`, 1, 'rejected', '2026-10-16T08:00:00.000Z');

        expect(await cycle(rmaId)).toMatchObject({ approved_at: null, pickup_dispatch_id: null, received_result: 'rejected', crm_case_id: null });
    });

    it('la cancelación de Inventarios queda con su hora y su origen', async () => {
        const { rmaId } = await approvedRma('RMA6');

        await publish('inventory.return.cancelled', 'inventory', 1, {
            rmaId, recordVersion: 2, cancelledAt: '2026-10-13T16:40:00.000Z', reasonCode: 'CUSTOMER_WITHDREW',
        });

        const row = await cycle(rmaId);
        expect(row.cancellation_source).toBe('inventory');
        expect(row.cancelled_at.toISOString()).toBe('2026-10-13T16:40:00.000Z');
        expect(row.approved_at.toISOString()).toBe('2026-10-12T10:58:30.000Z');
    });
});
