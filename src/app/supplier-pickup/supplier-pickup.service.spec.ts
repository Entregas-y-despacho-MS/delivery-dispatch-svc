import { ForbiddenException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { v7 as uuidv7 } from 'uuid';
import { SupplierPickupConflictException, SupplierPickupEvidenceRequiredException, SupplierPickupSignatureRequiredException } from './exceptions/supplier-pickup.exception.js';
import { SupplierPickupService } from './supplier-pickup.service.js';

const DISPATCH_ID = 21;
const DRIVER_ID = 9;
const ROUTE_BATCH_ID = 7;

function baseDispatch(overrides: Record<string, unknown> = {}) {
    return {
        dispatch_id: DISPATCH_ID,
        route_batch_id: ROUTE_BATCH_ID,
        dispatch_type: 'supplier_pickup',
        status: 'in_transit',
        tracking_code: 'DSP-2026-00099',
        source_order_ref: 'PO-1',
        custody_received_at: null,
        arrived_at_warehouse_at: null,
        ...overrides,
    };
}

describe('SupplierPickupService', () => {
    let dataSource: { transaction: ReturnType<typeof vi.fn> };
    let dispatchEvents: { findByClientEventId: ReturnType<typeof vi.fn>; create: ReturnType<typeof vi.fn> };
    let evidences: { findById: ReturnType<typeof vi.fn> };
    let incidents: { create: ReturnType<typeof vi.fn> };
    let statusPublication: { publishTransferUpdate: ReturnType<typeof vi.fn> };
    let returnPickups: { publishStatus: ReturnType<typeof vi.fn> };
    let outbox: { enqueue: ReturnType<typeof vi.fn> };
    let service: SupplierPickupService;
    let manager: { query: ReturnType<typeof vi.fn> };
    let orderEvents: { recordForDispatch: ReturnType<typeof vi.fn> };

    const items = [{ itemCode: 'SKU-1', receivedQuantity: 2 }, { itemCode: 'SKU-2', receivedQuantity: 3 }];
    const expectedItems = [{ item_code: 'SKU-1', expected_quantity: '2' }, { item_code: 'SKU-2', expected_quantity: '3' }];
    const gps = { lat: -16.5, lng: -68.12, accuracy: 8.4 };
    const SIGNATURE_ID = uuidv7();

    beforeEach(() => {
        manager = { query: vi.fn() };
        orderEvents = { recordForDispatch: vi.fn().mockResolvedValue('event-id') };
        dataSource = { transaction: vi.fn((work: (manager: unknown) => Promise<unknown>) => work(manager)) };
        dispatchEvents = { findByClientEventId: vi.fn().mockResolvedValue(null), create: vi.fn().mockResolvedValue(undefined) };
        evidences = { findById: vi.fn(async (id: string) => (id === SIGNATURE_ID ? { dispatchId: DISPATCH_ID, type: 'signature', fileUrl: 'https://files.test/sig.png' } : null)) };
        incidents = { create: vi.fn().mockResolvedValue(undefined) };
        statusPublication = { publishTransferUpdate: vi.fn().mockResolvedValue(1) };
        returnPickups = { publishStatus: vi.fn().mockResolvedValue(1) };
        outbox = { enqueue: vi.fn().mockResolvedValue(true) };
        service = new SupplierPickupService(
            dataSource as never, dispatchEvents as never, evidences as never, incidents as never, statusPublication as never, outbox as never, orderEvents as never, returnPickups as never,
        );
    });

    function mockOwnership(dispatch = baseDispatch()) {
        manager.query.mockImplementation(async (sql: string) => {
            if (sql.includes('SELECT route_batch_id FROM dispatches')) return [{ route_batch_id: dispatch.route_batch_id }];
            if (sql.includes('SELECT route_batch_id, driver_id FROM route_batches')) return [{ route_batch_id: ROUTE_BATCH_ID, driver_id: DRIVER_ID }];
            if (sql.includes('FROM dispatches d') && sql.includes('JOIN dispatch_types')) return [dispatch];
            return [];
        });
    }

    it('forbids a driver whose route does not include the dispatch', async () => {
        mockOwnership();
        manager.query.mockImplementation(async (sql: string) => {
            if (sql.includes('SELECT route_batch_id FROM dispatches')) return [{ route_batch_id: ROUTE_BATCH_ID }];
            if (sql.includes('SELECT route_batch_id, driver_id FROM route_batches')) return [{ route_batch_id: ROUTE_BATCH_ID, driver_id: 999 }];
            if (sql.includes('FROM dispatches d') && sql.includes('JOIN dispatch_types')) return [baseDispatch()];
            return [];
        });

        await expect(service.registerCollection(DISPATCH_ID, DRIVER_ID, {
            eventId: uuidv7(), items, receivedBoxes: 5, occurredAt: new Date().toISOString(), signatureId: SIGNATURE_ID, ...gps,
        })).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('rejects a dispatch that is not a supplier_pickup', async () => {
        mockOwnership(baseDispatch({ dispatch_type: 'delivery' }));

        await expect(service.registerCollection(DISPATCH_ID, DRIVER_ID, {
            eventId: uuidv7(), items, receivedBoxes: 5, occurredAt: new Date().toISOString(), signatureId: SIGNATURE_ID, ...gps,
        })).rejects.toMatchObject({ response: { error: 'DISPATCH_NOT_SUPPLIER_PICKUP' } });
    });

    it('rejects items that do not match exactly the expected set', async () => {
        manager.query.mockImplementation(async (sql: string) => {
            if (sql.includes('SELECT route_batch_id FROM dispatches')) return [{ route_batch_id: ROUTE_BATCH_ID }];
            if (sql.includes('SELECT route_batch_id, driver_id FROM route_batches')) return [{ route_batch_id: ROUTE_BATCH_ID, driver_id: DRIVER_ID }];
            if (sql.includes('FROM dispatches d') && sql.includes('JOIN dispatch_types')) return [baseDispatch()];
            if (sql.includes('FROM dispatch_pickup_items')) return [{ item_code: 'SKU-1', expected_quantity: '2' }];
            return [];
        });

        await expect(service.registerCollection(DISPATCH_ID, DRIVER_ID, {
            eventId: uuidv7(), items, receivedBoxes: 5, occurredAt: new Date().toISOString(), signatureId: SIGNATURE_ID, ...gps,
        })).rejects.toMatchObject({ response: { error: 'SUPPLIER_PICKUP_ITEMS_MISMATCH' } });
    });

    it('rejects a missing or foreign signature', async () => {
        mockOwnership();

        await expect(service.registerCollection(DISPATCH_ID, DRIVER_ID, {
            eventId: uuidv7(), items, receivedBoxes: 5, occurredAt: new Date().toISOString(), signatureId: uuidv7(), ...gps,
        })).rejects.toBeInstanceOf(SupplierPickupSignatureRequiredException);
    });

    it('requires reasonCode and a valid photo when a quantity differs from the expected one', async () => {
        manager.query.mockImplementation(async (sql: string) => {
            if (sql.includes('SELECT route_batch_id FROM dispatches')) return [{ route_batch_id: ROUTE_BATCH_ID }];
            if (sql.includes('SELECT route_batch_id, driver_id FROM route_batches')) return [{ route_batch_id: ROUTE_BATCH_ID, driver_id: DRIVER_ID }];
            if (sql.includes('FROM dispatches d') && sql.includes('JOIN dispatch_types')) return [baseDispatch()];
            if (sql.includes('FROM dispatch_pickup_items')) return expectedItems;
            return [];
        });

        await expect(service.registerCollection(DISPATCH_ID, DRIVER_ID, {
            eventId: uuidv7(),
            items: [{ itemCode: 'SKU-1', receivedQuantity: 1 }, { itemCode: 'SKU-2', receivedQuantity: 3 }],
            receivedBoxes: 5, occurredAt: new Date().toISOString(), signatureId: SIGNATURE_ID, ...gps,
        })).rejects.toBeInstanceOf(SupplierPickupEvidenceRequiredException);
    });

    it('rejects a photo that was not uploaded for this dispatch', async () => {
        manager.query.mockImplementation(async (sql: string) => {
            if (sql.includes('SELECT route_batch_id FROM dispatches')) return [{ route_batch_id: ROUTE_BATCH_ID }];
            if (sql.includes('SELECT route_batch_id, driver_id FROM route_batches')) return [{ route_batch_id: ROUTE_BATCH_ID, driver_id: DRIVER_ID }];
            if (sql.includes('FROM dispatches d') && sql.includes('JOIN dispatch_types')) return [baseDispatch()];
            if (sql.includes('FROM dispatch_pickup_items')) return expectedItems;
            return [];
        });
        evidences.findById.mockImplementation(async (id: string) =>
            id === SIGNATURE_ID ? { dispatchId: DISPATCH_ID, type: 'signature', fileUrl: 'https://files.test/sig.png' } : { dispatchId: 999, type: 'photo', fileUrl: 'https://files.test/x.jpg' },
        );

        await expect(service.registerCollection(DISPATCH_ID, DRIVER_ID, {
            eventId: uuidv7(),
            items: [{ itemCode: 'SKU-1', receivedQuantity: 1 }, { itemCode: 'SKU-2', receivedQuantity: 3 }],
            receivedBoxes: 5, occurredAt: new Date().toISOString(), reasonCode: 'INC-QTY', photoId: uuidv7(), signatureId: SIGNATURE_ID, ...gps,
        })).rejects.toBeInstanceOf(SupplierPickupEvidenceRequiredException);
    });

    it('collects a complete supplier pickup and writes it to the order/dispatch history in the same transaction (ST-69.2)', async () => {
        const dispatch = baseDispatch();
        manager.query.mockImplementation(async (sql: string) => {
            if (sql.includes('SELECT route_batch_id FROM dispatches')) return [{ route_batch_id: dispatch.route_batch_id }];
            if (sql.includes('SELECT route_batch_id, driver_id FROM route_batches')) return [{ route_batch_id: ROUTE_BATCH_ID, driver_id: DRIVER_ID }];
            if (sql.includes('FROM dispatches d') && sql.includes('JOIN dispatch_types')) return [dispatch];
            if (sql.includes('FROM dispatch_pickup_items')) return expectedItems;
            if (sql.includes('SELECT dispatch_status_id FROM dispatch_statuses')) return [{ dispatch_status_id: 11 }];
            if (sql.includes('WITH updated AS')) return [{ custody_received_at: new Date('2026-11-21T10:00:00.000Z') }];
            return [];
        });
        const occurredAt = new Date().toISOString();

        const result = await service.registerCollection(DISPATCH_ID, DRIVER_ID, {
            eventId: uuidv7(), items, receivedBoxes: 5, occurredAt, signatureId: SIGNATURE_ID, ...gps,
        });

        expect(result).toMatchObject({ dispatchId: DISPATCH_ID, status: 'picked_up_in_transit', hasDiscrepancy: false });
        expect(orderEvents.recordForDispatch).toHaveBeenCalledWith(DISPATCH_ID, expect.objectContaining({
            actor: { id: DRIVER_ID, role: 'driver' }, action: 'dispatch.pickup_collected',
            previousStatus: 'in_transit', newStatus: 'picked_up_in_transit', occurredAt: new Date(occurredAt),
        }), { manager });
    });

    it('does not re-run the handler for a replayed eventId, and returns the current custody time', async () => {
        const dispatch = baseDispatch({ custody_received_at: new Date('2026-11-03T14:00:00.000Z') });
        mockOwnership(dispatch);
        dispatchEvents.findByClientEventId.mockResolvedValue({
            dispatchId: DISPATCH_ID, eventType: 'status_changed', createdAt: new Date('2026-11-03T14:00:00.000Z'), metadata: { kind: 'supplier_pickup_collection' },
        });

        const result = await service.registerCollection(DISPATCH_ID, DRIVER_ID, {
            eventId: uuidv7(), items, receivedBoxes: 5, occurredAt: new Date().toISOString(), signatureId: SIGNATURE_ID, ...gps,
        });

        expect(result).toEqual({ dispatchId: DISPATCH_ID, status: 'picked_up_in_transit', custodyReceivedAt: dispatch.custody_received_at, hasDiscrepancy: false });
        expect(statusPublication.publishTransferUpdate).not.toHaveBeenCalled();
        expect(outbox.enqueue).not.toHaveBeenCalled();
    });

    it('rejects a reused eventId that belongs to a different event', async () => {
        mockOwnership();
        dispatchEvents.findByClientEventId.mockResolvedValue({ dispatchId: 999, eventType: 'status_changed', createdAt: new Date(), metadata: {} });

        await expect(service.registerCollection(DISPATCH_ID, DRIVER_ID, {
            eventId: uuidv7(), items, receivedBoxes: 5, occurredAt: new Date().toISOString(), signatureId: SIGNATURE_ID, ...gps,
        })).rejects.toBeInstanceOf(SupplierPickupConflictException);
    });

    it('registers the arrival of a customer return pickup and publishes it without changing the status (ST-80.2)', async () => {
        mockOwnership(baseDispatch({ dispatch_type: 'warehouse_return_pickup', status: 'picked_up_in_transit' }));
        const arrivedAt = new Date('2026-11-07T16:00:00.000Z');
        manager.query.mockImplementation(async (sql: string) => {
            if (sql.includes('SELECT route_batch_id FROM dispatches')) return [{ route_batch_id: ROUTE_BATCH_ID }];
            if (sql.includes('SELECT route_batch_id, driver_id FROM route_batches')) return [{ route_batch_id: ROUTE_BATCH_ID, driver_id: DRIVER_ID }];
            if (sql.includes('JOIN dispatch_types')) return [baseDispatch({ dispatch_type: 'warehouse_return_pickup', status: 'picked_up_in_transit' })];
            if (sql.includes('arrived_at_warehouse_at = $1')) return [{ arrived_at_warehouse_at: arrivedAt }];
            return [];
        });

        const result = await service.registerArrival(DISPATCH_ID, DRIVER_ID, { eventId: uuidv7(), occurredAt: arrivedAt.toISOString(), ...gps });

        expect(result).toEqual({ dispatchId: DISPATCH_ID, arrivedAtWarehouseAt: arrivedAt });
        expect(returnPickups.publishStatus).toHaveBeenCalledWith(manager, expect.objectContaining({ pickupDispatchId: DISPATCH_ID, status: 'arrived' }));
        expect(statusPublication.publishTransferUpdate).not.toHaveBeenCalled();
        expect(manager.query.mock.calls.some(([sql]) => String(sql).includes('SET dispatch_status_id'))).toBe(false);
    });

    it('still rejects the arrival of a delivery', async () => {
        mockOwnership(baseDispatch({ dispatch_type: 'delivery', status: 'picked_up_in_transit' }));

        await expect(service.registerArrival(DISPATCH_ID, DRIVER_ID, { eventId: uuidv7(), occurredAt: new Date().toISOString(), ...gps }))
            .rejects.toMatchObject({ response: { error: 'DISPATCH_NOT_SUPPLIER_PICKUP' } });
    });

    it('registers the arrival only after the pickup was collected', async () => {
        mockOwnership(baseDispatch({ status: 'in_transit' }));

        await expect(service.registerArrival(DISPATCH_ID, DRIVER_ID, { eventId: uuidv7(), occurredAt: new Date().toISOString(), ...gps }))
            .rejects.toMatchObject({ response: { error: 'DISPATCH_NOT_PICKED_UP' } });
    });

    it('refuses a second arrival for the same dispatch', async () => {
        mockOwnership(baseDispatch({ status: 'picked_up_in_transit', arrived_at_warehouse_at: new Date() }));

        await expect(service.registerArrival(DISPATCH_ID, DRIVER_ID, { eventId: uuidv7(), occurredAt: new Date().toISOString(), ...gps }))
            .rejects.toMatchObject({ response: { error: 'WAREHOUSE_ARRIVAL_ALREADY_REGISTERED' } });
    });

    describe('arrival of a customer return pickup that must change nothing (ST-306.2)', () => {
        const arrivedAt = new Date('2026-11-20T15:00:00.000Z');
        const arrivalDto = () => ({ eventId: uuidv7(), occurredAt: new Date().toISOString(), ...gps });
        const returnPickup = (overrides: Record<string, unknown> = {}) => baseDispatch({ dispatch_type: 'warehouse_return_pickup', status: 'picked_up_in_transit', ...overrides });

        function expectNothingWritten() {
            expect(manager.query.mock.calls.some(([sql]) => /\b(SET|INSERT)\b/i.test(String(sql)))).toBe(false);
            expect(dispatchEvents.create).not.toHaveBeenCalled();
            expect(statusPublication.publishTransferUpdate).not.toHaveBeenCalled();
            expect(orderEvents.recordForDispatch).not.toHaveBeenCalled();
        }

        it.each([
            ['another dispatch type', baseDispatch({ dispatch_type: 'delivery', status: 'picked_up_in_transit' }), 'DISPATCH_NOT_SUPPLIER_PICKUP'],
            ['a pickup still in transit', returnPickup({ status: 'in_transit' }), 'DISPATCH_NOT_PICKED_UP'],
            ['a pickup already confirmed by the warehouse', returnPickup({ status: 'returned_to_warehouse', arrived_at_warehouse_at: arrivedAt }), 'DISPATCH_NOT_PICKED_UP'],
            ['a second arrival with a new eventId', returnPickup({ arrived_at_warehouse_at: arrivedAt }), 'WAREHOUSE_ARRIVAL_ALREADY_REGISTERED'],
        ])('answers a conflict and writes nothing for %s', async (_case, dispatch, code) => {
            mockOwnership(dispatch);

            await expect(service.registerArrival(DISPATCH_ID, DRIVER_ID, arrivalDto())).rejects.toMatchObject({ response: { error: code } });

            expectNothingWritten();
        });

        it('answers a conflict and writes nothing when the eventId belongs to an event of another dispatch', async () => {
            mockOwnership(returnPickup());
            dispatchEvents.findByClientEventId.mockResolvedValue({ dispatchId: 999, eventType: 'status_changed', createdAt: new Date(), metadata: { kind: 'warehouse_arrival' } });

            await expect(service.registerArrival(DISPATCH_ID, DRIVER_ID, arrivalDto())).rejects.toMatchObject({ response: { error: 'EVENT_ID_ALREADY_USED' } });

            expectNothingWritten();
        });

        it('replays the original arrival after the warehouse receipt confirmed the return, without writing', async () => {
            mockOwnership(returnPickup({ status: 'returned_to_warehouse', arrived_at_warehouse_at: arrivedAt }));
            dispatchEvents.findByClientEventId.mockResolvedValue({
                dispatchId: DISPATCH_ID, eventType: 'status_changed', createdAt: new Date('2026-11-20T15:00:01.000Z'), metadata: { kind: 'warehouse_arrival' },
            });

            const result = await service.registerArrival(DISPATCH_ID, DRIVER_ID, arrivalDto());

            expect(result).toEqual({ dispatchId: DISPATCH_ID, arrivedAtWarehouseAt: arrivedAt });
            expectNothingWritten();
        });

        it('never moves the dispatch to returned_to_warehouse: only the arrival timestamp is written', async () => {
            mockOwnership(returnPickup());
            manager.query.mockImplementation(async (sql: string) => {
                if (sql.includes('SELECT route_batch_id FROM dispatches')) return [{ route_batch_id: ROUTE_BATCH_ID }];
                if (sql.includes('SELECT route_batch_id, driver_id FROM route_batches')) return [{ route_batch_id: ROUTE_BATCH_ID, driver_id: DRIVER_ID }];
                if (sql.includes('JOIN dispatch_types')) return [returnPickup()];
                if (sql.includes('arrived_at_warehouse_at = $1')) return [{ arrived_at_warehouse_at: arrivedAt }];
                return [];
            });

            await service.registerArrival(DISPATCH_ID, DRIVER_ID, arrivalDto());

            const writes = manager.query.mock.calls.map(([sql]) => String(sql)).filter((sql) => /\b(SET|INSERT)\b/i.test(sql));
            expect(writes).toHaveLength(1);
            expect(writes[0]).toContain('arrived_at_warehouse_at');
            expect(writes[0]).not.toContain('dispatch_status_id');
            // Inventory hears the arrival with the return-pickup message, and the generic transfer message is no longer sent for it.
            expect(returnPickups.publishStatus).toHaveBeenCalledWith(manager, expect.objectContaining({ pickupDispatchId: DISPATCH_ID, status: 'arrived' }));
            expect(statusPublication.publishTransferUpdate).not.toHaveBeenCalled();
        });
    });

    it('rejects a collection eventId reused against the arrival endpoint, and vice versa', async () => {
        mockOwnership(baseDispatch({ status: 'picked_up_in_transit' }));
        dispatchEvents.findByClientEventId.mockResolvedValue({
            dispatchId: DISPATCH_ID, eventType: 'status_changed', createdAt: new Date(), metadata: { kind: 'supplier_pickup_collection' },
        });

        await expect(service.registerArrival(DISPATCH_ID, DRIVER_ID, { eventId: uuidv7(), occurredAt: new Date().toISOString(), ...gps }))
            .rejects.toBeInstanceOf(SupplierPickupConflictException);

        dispatchEvents.findByClientEventId.mockResolvedValue({
            dispatchId: DISPATCH_ID, eventType: 'status_changed', createdAt: new Date(), metadata: { kind: 'warehouse_arrival' },
        });

        await expect(service.registerCollection(DISPATCH_ID, DRIVER_ID, {
            eventId: uuidv7(), items, receivedBoxes: 5, occurredAt: new Date().toISOString(), signatureId: SIGNATURE_ID, ...gps,
        })).rejects.toBeInstanceOf(SupplierPickupConflictException);
    });
});
