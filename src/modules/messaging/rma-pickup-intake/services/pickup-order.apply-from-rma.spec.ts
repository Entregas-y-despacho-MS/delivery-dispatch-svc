import { describe, expect, it, vi } from 'vitest';
import type { EntityManager } from 'typeorm';
import { RejectedMessageException } from '../../../../plugins/messaging/exceptions/rejected-message.exception.js';
import type { RmaPickupRequestedData } from '../domain/rma-pickup-message.types.js';
import { PickupOrderService } from './pickup-order.service.js';

const data: RmaPickupRequestedData = {
    rmaId: 'RMA-1',
    recordVersion: 2,
    updatedAt: '2026-11-03T14:00:00Z',
    approvedAt: '2026-11-03T13:00:00Z',
    warehouseId: 'WH-LPZ-01',
    contact: { name: 'Cliente Uno', phone: '77712345' },
    pickupAddress: { line: 'Av. Nueva 99', location: { latitude: -17.78, longitude: -63.18 } },
    returnReason: 'Producto defectuoso',
    packages: [{ packageId: 'PKG-2', lengthCm: 30, widthCm: 20, heightCm: 15, grossWeightKg: 4.5 }],
};

interface Stop {
    dispatch_id: number;
    route_batch_id: number | null;
    status: string;
    version: number;
}

/** Answers each SQL by what it does, so the spec reads as a scenario and not as a sequence of calls. */
function manager(stop: Stop | null, options: { zone?: number | null; warehouse?: number | null } = {}) {
    const zone = options.zone === undefined ? 3 : options.zone;
    const warehouse = options.warehouse === undefined ? 9 : options.warehouse;
    const query = vi.fn(async (sql: string, _params?: unknown[]) => {
        if (sql.includes('FROM dispatches d') && sql.includes('FOR UPDATE')) return stop ? [stop] : [];
        if (sql.includes('FROM warehouses')) return warehouse === null ? [] : [{ warehouse_id: warehouse }];
        if (sql.includes('FROM delivery_zones')) return zone === null ? [] : [{ id: zone }];
        if (sql.includes('INSERT INTO dispatches')) return [{ dispatch_id: 77 }];
        return [];
    });
    return { query, options: { manager: { query } as unknown as EntityManager } };
}

const sqlOf = (query: ReturnType<typeof manager>['query'], fragment: string) =>
    query.mock.calls.filter(([sql]) => String(sql).includes(fragment));

describe('PickupOrderService.applyFromRma (ST-308.3)', () => {
    const service = new PickupOrderService(undefined as never);

    it('creates the stop the first time the RMA arrives', async () => {
        const { query, options } = manager(null);

        const outcome = await service.applyFromRma(data, options);

        expect(outcome).toEqual({ kind: 'created', dispatchId: 77, status: 'pickup_scheduled' });
        expect(sqlOf(query, 'INSERT INTO dispatches')).toHaveLength(1);
        expect(sqlOf(query, 'UPDATE dispatches')).toHaveLength(0);
    });

    it('updates the same stop in a newer version, without inserting another dispatch', async () => {
        const { query, options } = manager({ dispatch_id: 40, route_batch_id: null, status: 'pickup_scheduled', version: 0 });

        const outcome = await service.applyFromRma(data, options);

        expect(outcome).toEqual({ kind: 'updated', dispatchId: 40, status: 'pickup_scheduled', previousStatus: 'pickup_scheduled', version: 0 });
        expect(sqlOf(query, 'INSERT INTO dispatches')).toHaveLength(0);
        const [update] = sqlOf(query, 'UPDATE dispatches');
        expect(update[1]).toEqual(expect.arrayContaining(['pickup_scheduled', 'Av. Nueva 99', 'Cliente Uno', 'Producto defectuoso', 9, 1, 40]));
        const [event] = sqlOf(query, 'INSERT INTO dispatch_events');
        expect(String(event[0])).toContain('updated_from_rma');
        expect(JSON.parse(event[1]![1] as string)).toMatchObject({ rmaId: 'RMA-1', recordVersion: 2, previousStatus: 'pickup_scheduled' });
    });

    it('never touches the evidence, the attempts or the receipt of the stop', async () => {
        const { query, options } = manager({ dispatch_id: 40, route_batch_id: null, status: 'pickup_scheduled', version: 0 });

        await service.applyFromRma(data, options);

        const written = query.mock.calls.map(([sql]) => String(sql)).join('\n');
        expect(written).not.toMatch(/delivery_evidences|delivery_attempts|warehouse_receipts\b/);
        // A package a receipt item points at is never deleted.
        const [removal] = sqlOf(query, 'DELETE FROM dispatch_packages');
        expect(String(removal[0])).toContain('warehouse_receipt_items');
    });

    it('upserts the packages by external id and removes only the ones the message no longer lists', async () => {
        const { query, options } = manager({ dispatch_id: 40, route_batch_id: null, status: 'pickup_scheduled', version: 0 });

        await service.applyFromRma(data, options);

        const [upsert] = sqlOf(query, 'INSERT INTO dispatch_packages');
        expect(String(upsert[0])).toContain('ON CONFLICT (dispatch_id, external_package_id) DO UPDATE');
        expect(upsert[1]).toEqual([40, 'PKG-2', 30, 20, 15, 4.5]);
        const [removal] = sqlOf(query, 'DELETE FROM dispatch_packages');
        expect(removal[1]).toEqual([40, ['PKG-2']]);
    });

    it('leaves the packages alone when the message does not carry them', async () => {
        const { query, options } = manager({ dispatch_id: 40, route_batch_id: null, status: 'pickup_scheduled', version: 0 });

        await service.applyFromRma({ ...data, packages: undefined }, options);

        expect(sqlOf(query, 'dispatch_packages')).toHaveLength(0);
        // estimated_boxes keeps its value (COALESCE with NULL).
        const [update] = sqlOf(query, 'UPDATE dispatches');
        expect(update[1]![11]).toBeNull();
        expect(String(update[0])).toContain('COALESCE($12, estimated_boxes)');
    });

    it('moves the stop from address_review to pickup_scheduled when the new address has a zone', async () => {
        const { options } = manager({ dispatch_id: 40, route_batch_id: null, status: 'address_review', version: 0 });

        const outcome = await service.applyFromRma(data, options);

        expect(outcome).toMatchObject({ kind: 'updated', status: 'pickup_scheduled', previousStatus: 'address_review' });
    });

    it('moves the stop back to address_review when the new address has no zone', async () => {
        const { options } = manager({ dispatch_id: 40, route_batch_id: null, status: 'pickup_scheduled', version: 0 }, { zone: null });

        const outcome = await service.applyFromRma(data, options);

        expect(outcome).toMatchObject({ kind: 'updated', status: 'address_review', previousStatus: 'pickup_scheduled' });
    });

    it('does not modify a stop that is already in a route batch: it alerts the coordinator', async () => {
        const { query, options } = manager({ dispatch_id: 40, route_batch_id: 5, status: 'pickup_scheduled', version: 3 });

        const outcome = await service.applyFromRma(data, options);

        expect(outcome).toEqual({ kind: 'attention_required', dispatchId: 40, status: 'pickup_scheduled' });
        expect(sqlOf(query, 'UPDATE dispatches')).toHaveLength(0);
        expect(sqlOf(query, 'dispatch_packages')).toHaveLength(0);
        const [event] = sqlOf(query, 'INSERT INTO dispatch_events');
        expect(String(event[0])).toContain('change_requires_attention');
        expect(JSON.parse(event[1]![1] as string)).toMatchObject({ source: 'inventory', rmaId: 'RMA-1', changeType: 'rma_changed', recordVersion: 2 });
        const [audit] = sqlOf(query, 'INSERT INTO audit_logs');
        expect(audit[1]![0]).toBe('rma_pickup_update_requires_coordinator');
    });

    it.each(['picked_up_in_transit', 'returned_to_warehouse', 'failed'])('does not modify a stop in %s: it alerts the coordinator', async (status) => {
        const { query, options } = manager({ dispatch_id: 40, route_batch_id: null, status, version: 3 });

        const outcome = await service.applyFromRma(data, options);

        expect(outcome).toMatchObject({ kind: 'attention_required', status });
        expect(sqlOf(query, 'UPDATE dispatches')).toHaveLength(0);
    });

    it('does not reopen a cancelled stop and does not alert', async () => {
        const { query, options } = manager({ dispatch_id: 40, route_batch_id: null, status: 'cancelled', version: 1 });

        const outcome = await service.applyFromRma(data, options);

        expect(outcome).toEqual({ kind: 'ignored_cancelled', dispatchId: 40, status: 'cancelled' });
        expect(sqlOf(query, 'UPDATE dispatches')).toHaveLength(0);
        expect(sqlOf(query, 'INSERT INTO')).toHaveLength(0);
    });

    it('rejects an unknown warehouse on an update before writing anything', async () => {
        const { query, options } = manager({ dispatch_id: 40, route_batch_id: null, status: 'pickup_scheduled', version: 0 }, { warehouse: null });

        const error = await service.applyFromRma(data, options).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(RejectedMessageException);
        expect((error as RejectedMessageException).reasonCode).toBe('unknown_warehouse');
        expect(sqlOf(query, 'UPDATE dispatches')).toHaveLength(0);
    });

    it('rejects the reserved MANUAL- prefix before it can match a pickup registered by hand', async () => {
        const { query, options } = manager({ dispatch_id: 40, route_batch_id: null, status: 'pickup_scheduled', version: 0 });

        const error = await service.applyFromRma({ ...data, rmaId: 'MANUAL-DSP-2026-00001' }, options).catch((e: unknown) => e);

        expect((error as RejectedMessageException).reasonCode).toBe('reserved_rma_prefix');
        expect(query).not.toHaveBeenCalled();
    });
});
