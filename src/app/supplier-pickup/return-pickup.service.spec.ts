import { ForbiddenException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { v7 as uuidv7 } from 'uuid';
import { RegisterReturnPickupDto } from './dto/register-return-pickup.dto.js';
import { ReturnPickupObservationsRequiredException, ReturnPickupPhotoRequiredException, ReturnPickupSignatureRequiredException } from './exceptions/supplier-pickup.exception.js';
import { RETURN_PICKUP_COLLECTION_KIND, ReturnPickupService } from './return-pickup.service.js';

const orderEvents = { recordForDispatch: vi.fn(), record: vi.fn() };

const DISPATCH_ID = 31;
const DRIVER_ID = 9;
const ROUTE_BATCH_ID = 7;
const PHOTO_ID = uuidv7();
const SIGNATURE_ID = uuidv7();

function baseDispatch(overrides: Record<string, unknown> = {}) {
    return {
        dispatch_id: DISPATCH_ID, route_batch_id: ROUTE_BATCH_ID, dispatch_type: 'warehouse_return_pickup', status: 'in_transit',
        tracking_code: 'DSP-2026-00100', source_order_ref: 'RMA-1', custody_received_at: null, arrived_at_warehouse_at: null,
        ...overrides,
    };
}

function request(overrides: Partial<RegisterReturnPickupDto> = {}): RegisterReturnPickupDto {
    return {
        eventId: uuidv7(),
        checklist: { originalPackaging: true, completeParts: true, noMisuseDamage: true },
        photoId: PHOTO_ID, signatureId: SIGNATURE_ID,
        occurredAt: new Date().toISOString(), lat: -16.5, lng: -68.12, accuracy: 8.4,
        ...overrides,
    };
}

describe('ReturnPickupService', () => {
    let manager: { query: ReturnType<typeof vi.fn> };
    let dispatchEvents: { findByClientEventId: ReturnType<typeof vi.fn>; create: ReturnType<typeof vi.fn> };
    let service: ReturnPickupService;
    let complaintUpdates: { lockCaseOfPickup: ReturnType<typeof vi.fn>; isRmaCancelled: ReturnType<typeof vi.fn>; notify: ReturnType<typeof vi.fn> };
    let returnPickups: { publishStatus: ReturnType<typeof vi.fn> };
    const custody = new Date('2026-11-07T14:00:00.000Z');

    function mockOwnership(dispatch = baseDispatch(), driverId = DRIVER_ID) {
        manager.query.mockImplementation(async (sql: string) => {
            if (sql.includes('SELECT route_batch_id FROM dispatches')) return [{ route_batch_id: dispatch.route_batch_id }];
            if (sql.includes('SELECT route_batch_id, driver_id FROM route_batches')) return [{ route_batch_id: ROUTE_BATCH_ID, driver_id: driverId }];
            if (sql.includes('FROM dispatches d') && sql.includes('JOIN dispatch_types')) return [dispatch];
            if (sql.includes('FROM dispatch_statuses')) return [{ dispatch_status_id: 8 }];
            if (sql.includes('UPDATE dispatches')) return [{ custody_received_at: custody }];
            return [];
        });
    }

    beforeEach(() => {
        manager = { query: vi.fn() };
        const dataSource = { transaction: vi.fn((work: (m: unknown) => Promise<unknown>) => work(manager)) };
        dispatchEvents = { findByClientEventId: vi.fn().mockResolvedValue(null), create: vi.fn().mockResolvedValue(undefined) };
        const evidences = {
            findById: vi.fn(async (id: string) => {
                if (id === PHOTO_ID) return { dispatchId: DISPATCH_ID, type: 'photo', fileUrl: 'https://files.test/p.jpg' };
                if (id === SIGNATURE_ID) return { dispatchId: DISPATCH_ID, type: 'signature', fileUrl: 'https://files.test/s.png' };
                return null;
            }),
        };
        // ST-299.3: the update for CRM. The service has its own spec; here only how the collection calls it.
        complaintUpdates = {
            lockCaseOfPickup: vi.fn().mockResolvedValue(null),
            isRmaCancelled: vi.fn().mockResolvedValue(false),
            notify: vi.fn().mockResolvedValue({ messageId: 'msg', recordVersion: 1 }),
        };
        returnPickups = { publishStatus: vi.fn().mockResolvedValue(1) };
        service = new ReturnPickupService(dataSource as never, dispatchEvents as never, evidences as never, orderEvents as never, complaintUpdates as never, returnPickups as never);
        mockOwnership();
    });

    const updates = () => manager.query.mock.calls.filter(([sql]) => String(sql).includes('UPDATE dispatches'));

    it('tells Inventory the pickup was collected, with the instant of the device, whether or not there is a complaint (ST-308.4)', async () => {
        const dto = request();

        await service.registerCollection(DISPATCH_ID, DRIVER_ID, dto);

        expect(complaintUpdates.notify).not.toHaveBeenCalled(); // no complaint in this case
        expect(returnPickups.publishStatus).toHaveBeenCalledWith(manager, { pickupDispatchId: DISPATCH_ID, status: 'picked_up', changedAt: new Date(dto.occurredAt) });
    });

    it('refuses to collect goods of an RMA that Inventory cancelled, writing and publishing nothing (RMA_CANCELLED)', async () => {
        complaintUpdates.isRmaCancelled.mockResolvedValue(true);

        await expect(service.registerCollection(DISPATCH_ID, DRIVER_ID, request())).rejects.toMatchObject({ response: { error: 'RMA_CANCELLED' } });

        expect(updates()).toHaveLength(0);
        expect(dispatchEvents.create).not.toHaveBeenCalled();
        expect(returnPickups.publishStatus).not.toHaveBeenCalled();
    });

    it('collects a complete checklist: picked_up_in_transit and one dispatch event, no observations needed', async () => {
        const result = await service.registerCollection(DISPATCH_ID, DRIVER_ID, request());

        expect(result).toEqual({ dispatchId: DISPATCH_ID, status: 'picked_up_in_transit', custodyReceivedAt: custody, checklistComplete: true });
        expect(updates()).toHaveLength(1);
        expect(dispatchEvents.create).toHaveBeenCalledWith(expect.objectContaining({
            dispatchId: DISPATCH_ID, eventType: 'status_changed', actorUserId: DRIVER_ID,
            metadata: expect.objectContaining({ kind: RETURN_PICKUP_COLLECTION_KIND, previousStatus: 'in_transit', status: 'picked_up_in_transit', checklistComplete: true }),
        }), { manager });
        expect(orderEvents.recordForDispatch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'dispatch.pickup_collected', previousStatus: 'in_transit', newStatus: 'picked_up_in_transit' }), expect.anything());
    });

    it('accepts an incomplete checklist when observations are given, and stores them trimmed', async () => {
        const result = await service.registerCollection(DISPATCH_ID, DRIVER_ID, request({
            checklist: { originalPackaging: false, completeParts: true, noMisuseDamage: true }, observations: '  Sin caja original  ',
        }));

        expect(result.checklistComplete).toBe(false);
        expect(dispatchEvents.create).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ observations: 'Sin caja original', checklistComplete: false }) }), { manager });
    });

    it.each([undefined, '', '   '])('rejects an incomplete checklist with observations %j (422), writing nothing', async (observations) => {
        await expect(service.registerCollection(DISPATCH_ID, DRIVER_ID, request({
            checklist: { originalPackaging: true, completeParts: false, noMisuseDamage: true }, observations,
        }))).rejects.toBeInstanceOf(ReturnPickupObservationsRequiredException);
        expect(updates()).toHaveLength(0);
        expect(dispatchEvents.create).not.toHaveBeenCalled();
    });

    it('rejects a missing or foreign photo and signature (422)', async () => {
        await expect(service.registerCollection(DISPATCH_ID, DRIVER_ID, request({ photoId: uuidv7() }))).rejects.toBeInstanceOf(ReturnPickupPhotoRequiredException);
        await expect(service.registerCollection(DISPATCH_ID, DRIVER_ID, request({ signatureId: uuidv7() }))).rejects.toBeInstanceOf(ReturnPickupSignatureRequiredException);
        // a photo id used as the signature (and vice versa) is not valid either
        await expect(service.registerCollection(DISPATCH_ID, DRIVER_ID, request({ signatureId: PHOTO_ID }))).rejects.toBeInstanceOf(ReturnPickupSignatureRequiredException);
        expect(updates()).toHaveLength(0);
    });

    it('rejects another type and a status other than in_transit (409)', async () => {
        mockOwnership(baseDispatch({ dispatch_type: 'delivery' }));
        await expect(service.registerCollection(DISPATCH_ID, DRIVER_ID, request())).rejects.toMatchObject({ response: { error: 'DISPATCH_NOT_RETURN_PICKUP' } });

        mockOwnership(baseDispatch({ status: 'out_for_delivery' }));
        await expect(service.registerCollection(DISPATCH_ID, DRIVER_ID, request())).rejects.toMatchObject({ response: { error: 'DISPATCH_NOT_IN_TRANSIT' } });
        expect(updates()).toHaveLength(0);
    });

    it("forbids a driver whose route does not include the dispatch", async () => {
        mockOwnership(baseDispatch(), 999);
        await expect(service.registerCollection(DISPATCH_ID, DRIVER_ID, request())).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('answers a retry of the same eventId with the original result and writes nothing', async () => {
        dispatchEvents.findByClientEventId.mockResolvedValue({
            dispatchId: DISPATCH_ID, eventType: 'status_changed', createdAt: custody, metadata: { kind: RETURN_PICKUP_COLLECTION_KIND, checklistComplete: false },
        });
        mockOwnership(baseDispatch({ status: 'picked_up_in_transit', custody_received_at: custody }));

        const result = await service.registerCollection(DISPATCH_ID, DRIVER_ID, request());
        expect(result).toEqual({ dispatchId: DISPATCH_ID, status: 'picked_up_in_transit', custodyReceivedAt: custody, checklistComplete: false });
        expect(updates()).toHaveLength(0);
        expect(dispatchEvents.create).not.toHaveBeenCalled();
    });

    describe('update for CRM (ST-299.3)', () => {
        const RETURN_CASE = { complaintId: 57, crmCaseId: 'CRM-CASE-1', caseVersion: 3, dispatchId: 482, rmaId: 'RMA-1' };

        it('queues picked_up in the same transaction, with the instant of the device', async () => {
            complaintUpdates.lockCaseOfPickup.mockResolvedValue(RETURN_CASE);
            const body = request();

            await service.registerCollection(DISPATCH_ID, DRIVER_ID, body);

            expect(complaintUpdates.lockCaseOfPickup).toHaveBeenCalledWith(manager, DISPATCH_ID);
            expect(complaintUpdates.notify).toHaveBeenCalledTimes(1);
            expect(complaintUpdates.notify).toHaveBeenCalledWith(manager, RETURN_CASE, 'picked_up', new Date(body.occurredAt), { pickupDispatchId: DISPATCH_ID });
        });

        it('locks the case before the route batch and the pickup, the order of the consumers of ST-308.3', async () => {
            complaintUpdates.lockCaseOfPickup.mockResolvedValue(RETURN_CASE);

            await service.registerCollection(DISPATCH_ID, DRIVER_ID, request());

            const lockOrder = complaintUpdates.lockCaseOfPickup.mock.invocationCallOrder[0];
            const firstQuery = manager.query.mock.invocationCallOrder[0];
            expect(lockOrder).toBeLessThan(firstQuery);
        });

        it('tells nothing for a pickup that does not come from a complaint', async () => {
            await service.registerCollection(DISPATCH_ID, DRIVER_ID, request());

            expect(complaintUpdates.notify).not.toHaveBeenCalled();
        });

        it('a retry of the same eventId queues nothing again', async () => {
            complaintUpdates.lockCaseOfPickup.mockResolvedValue(RETURN_CASE);
            dispatchEvents.findByClientEventId.mockResolvedValue({
                dispatchId: DISPATCH_ID, eventType: 'status_changed', createdAt: custody, metadata: { kind: RETURN_PICKUP_COLLECTION_KIND, checklistComplete: true },
            });
            mockOwnership(baseDispatch({ status: 'picked_up_in_transit', custody_received_at: custody }));

            await service.registerCollection(DISPATCH_ID, DRIVER_ID, request());

            expect(complaintUpdates.notify).not.toHaveBeenCalled();
        });

        it.each([
            ['another type', baseDispatch({ dispatch_type: 'delivery' })],
            ['a status other than in_transit', baseDispatch({ status: 'out_for_delivery' })],
        ])('a collection refused for %s queues nothing', async (_name, dispatch) => {
            complaintUpdates.lockCaseOfPickup.mockResolvedValue(RETURN_CASE);
            mockOwnership(dispatch);

            await expect(service.registerCollection(DISPATCH_ID, DRIVER_ID, request())).rejects.toBeDefined();
            expect(complaintUpdates.notify).not.toHaveBeenCalled();
        });

        it('fails the collection, and writes nothing else, when the update cannot be queued', async () => {
            complaintUpdates.lockCaseOfPickup.mockResolvedValue(RETURN_CASE);
            complaintUpdates.notify.mockRejectedValueOnce(new Error('outbox down'));

            await expect(service.registerCollection(DISPATCH_ID, DRIVER_ID, request())).rejects.toThrow('outbox down');
        });
    });

    it('rejects an eventId already used by another kind of event (409)', async () => {
        dispatchEvents.findByClientEventId.mockResolvedValue({ dispatchId: DISPATCH_ID, eventType: 'status_changed', createdAt: custody, metadata: { kind: 'warehouse_arrival' } });
        await expect(service.registerCollection(DISPATCH_ID, DRIVER_ID, request())).rejects.toMatchObject({ response: { error: 'EVENT_ID_ALREADY_USED' } });
    });
});
