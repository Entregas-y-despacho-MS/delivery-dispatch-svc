import { ForbiddenException, UnprocessableEntityException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DispatchEventsService } from '../../../modules/dispatch/dispatch-events/services/dispatch-events.service.js';
import { DeliveryEvidencesService } from '../../../modules/dispatch/delivery-evidences/services/delivery-evidences.service.js';
import { DispatchNotFoundException } from '../../../modules/dispatch/dispatches/exceptions/dispatch-not-found.exception.js';
import { DispatchStatusEnum } from '../../../shared/enums/dispatch-status.enum.js';
import { DISPATCH_STATUS_CHANGED_EVENT } from '../dispatch-status-changed.event.js';
import { DispatchStatusConflictException } from '../exceptions/dispatch-status-conflict.exception.js';
import { UpdateDispatchStatusDto } from '../dto/update-dispatch-status.dto.js';
import { DispatchStatusService } from './dispatch-status.service.js';
import { RouteBatchClosingService } from '../../route-batch-closing/services/route-batch-closing.service.js';
import { DispatchStatusPublicationService } from '../../../modules/dispatch/dispatch-status-publication/dispatch-status-publication.service.js';

const eventId = '01933b6e-7f2a-7c3d-9a1b-2f8e6c4d5a10';
const evidenceId = '01933b6e-7f2a-7c3d-9a1b-2f8e6c4d5a11';
// The fixture dispatch has policy `hand_delivery_standard`, so a delivery presents a signature.
const dto = (status: UpdateDispatchStatusDto['status']): UpdateDispatchStatusDto => ({
    status, eventId, occurredAt: new Date().toISOString(), lat: -16.5, lng: -68.1, accuracy: 8.4,
    ...(status === DispatchStatusEnum.DELIVERED && { evidence: { evidenceId, type: 'signature' as const } }),
});
const storedSignature = (override: Record<string, unknown> = {}) => ({
    id: evidenceId, dispatchId: 12, type: 'signature', fileUrl: 'https://files.test/s.png', capturedAt: new Date(),
    receiverName: 'Maria Lopez', receiverDocument: '1234567', ...override,
});

function setup(options: {
    current?: string;
    dispatchType?: string;
    driverId?: number;
    batchStatus?: string;
    identity?: { route_batch_id: number | null; dispatch_type?: string }[];
    /** The case of the RMA that `lockCaseOfPickup` finds for a return pickup (ST-299.3); none by default. */
    returnCase?: { complaintId: number; crmCaseId: string; caseVersion: number; dispatchId: number; rmaId: string } | null;
    batch?: { id: number; driver_id: number | null; status: string }[];
    latest?: { created_at: Date }[];
    active?: { dispatch_id: number }[];
    target?: { dispatch_status_id: number }[];
    updated?: { updated_at: Date }[];
    remaining?: { dispatch_id: number }[];
    closed?: { closed_at: Date }[];
    previous?: { dispatchId: number; eventType: string; createdAt: Date; metadata: Record<string, unknown> } | null;
    /** What `delivery_evidences` holds for the referenced id: a complete signature by default, `null` for no row. */
    evidence?: Record<string, unknown> | null;
} = {}) {
    const saved = new Date();
    const state = {
        identity: options.identity ?? [{ route_batch_id: 55, dispatch_type: options.dispatchType ?? 'delivery' }],
        batch: options.batch ?? [{ id: 55, driver_id: options.driverId ?? 7, status: options.batchStatus ?? 'in_execution' }],
        dispatch: [{ id: 12, route_batch_id: 55, status: options.current ?? DispatchStatusEnum.OUT_FOR_DELIVERY, dispatch_type: options.dispatchType ?? 'delivery', evidence_policy: 'hand_delivery_standard', version: 4, updated_at: saved }],
        latest: options.latest ?? [], active: options.active ?? [], target: options.target ?? [{ dispatch_status_id: 3 }], updated: options.updated ?? [{ updated_at: saved }],
        remaining: options.remaining ?? [{ dispatch_id: 12 }], closed: options.closed ?? [{ closed_at: saved }],
    };
    const queryResults = [
        {
            name: 'dispatch identity',
            matches: (sql: string) => sql.startsWith('SELECT d.route_batch_id, t.name AS dispatch_type FROM dispatches d'),
            rows: state.identity,
        },
        {
            name: 'active route dispatch',
            matches: (sql: string) => sql.startsWith('SELECT d.dispatch_id FROM dispatches') && sql.includes('ds.name = $3'),
            rows: state.active,
        },
        {
            name: 'open route dispatch',
            matches: (sql: string) => sql.startsWith('SELECT d.dispatch_id FROM dispatches') && sql.includes('ds.name = ANY'),
            rows: state.remaining,
        },
        {
            name: 'route batch lock',
            matches: (sql: string) => sql.startsWith('SELECT route_batch_id AS id, driver_id, status FROM route_batches'),
            rows: state.batch,
        },
        {
            name: 'dispatch state',
            matches: (sql: string) => sql.startsWith('SELECT d.dispatch_id AS id, d.route_batch_id'),
            rows: state.dispatch,
        },
        {
            name: 'latest status event',
            matches: (sql: string) => sql.includes("event_type = 'status_changed'"),
            rows: state.latest,
        },
        {
            name: 'target status',
            matches: (sql: string) => sql.startsWith('SELECT dispatch_status_id FROM dispatch_statuses'),
            rows: state.target,
        },
        {
            name: 'dispatch update',
            matches: (sql: string) => sql.startsWith('WITH updated AS') && sql.includes('UPDATE dispatches'),
            rows: state.updated,
        },
        {
            name: 'route batch close',
            matches: (sql: string) => sql.startsWith('UPDATE route_batches'),
            rows: [state.closed, state.closed.length],
        },
        {
            name: 'closed route event',
            matches: (sql: string) => sql.startsWith('INSERT INTO route_batch_events'),
            rows: [],
        },
    ];
    const manager = { query: vi.fn(async (sql: string) => {
        const normalizedSql = sql.replace(/\s+/g, ' ').trim();
        const matches = queryResults.filter((query) => query.matches(normalizedSql));
        if (matches.length !== 1) {
            throw new Error(`Expected one SQL fixture match, found ${matches.length}: ${normalizedSql}`);
        }
        return matches[0].rows;
    }) };
    const dataSource = { transaction: vi.fn(async (work: (manager: unknown) => unknown) => work(manager)) };
    const dispatchEvents = {
        findByClientEventId: vi.fn().mockResolvedValue(options.previous ?? null),
        create: vi.fn().mockResolvedValue(undefined),
    };
    const deliveryEvidences = { findById: vi.fn().mockResolvedValue(options.evidence === undefined ? storedSignature() : options.evidence) };
    const statusPublication = { publish: vi.fn().mockResolvedValue(1) };
    const events = { emit: vi.fn() };
    const orderEvents = { recordForDispatch: vi.fn().mockResolvedValue('event-id'), record: vi.fn() };
    // ST-299.3: the update for CRM of a failed return pickup. The service itself has its own spec; here only how this one calls it.
    const complaintUpdates = {
        lockCaseOfPickup: vi.fn().mockResolvedValue(options.returnCase ?? null),
        pickupFailureReason: vi.fn().mockResolvedValue('INC_CUST_ABSENT'),
        notify: vi.fn().mockResolvedValue({ messageId: 'msg', recordVersion: 1 }),
    };
    // ST-308.4: the status message for Inventory, published for every failed return pickup, with or without a complaint.
    const returnPickups = { publishStatus: vi.fn().mockResolvedValue(1) };
    const service = new DispatchStatusService(
        dataSource as never,
        dispatchEvents as unknown as DispatchEventsService,
        deliveryEvidences as unknown as DeliveryEvidencesService,
        events as unknown as EventEmitter2,
        statusPublication as unknown as DispatchStatusPublicationService,
        new RouteBatchClosingService(),
        orderEvents as never,
        complaintUpdates as never,
        returnPickups as never,
    );
    return { service, manager, dataSource, dispatchEvents, deliveryEvidences, events, statusPublication, saved, orderEvents, complaintUpdates, returnPickups };
}

describe('DispatchStatusService.update', () => {
    beforeEach(() => vi.clearAllMocks());

    it('transitions to in_transit, logs actor/event/GPS and emits only after transaction', async () => {
        const ctx = setup();
        ctx.dataSource.transaction.mockImplementationOnce(async (work: (manager: unknown) => unknown) => {
            const result = await work(ctx.manager);
            expect(ctx.events.emit).not.toHaveBeenCalled();
            return result;
        });

        const result = await ctx.service.update(12, dto(DispatchStatusEnum.IN_TRANSIT), 7);

        expect(result).toMatchObject({ dispatchId: 12, status: 'in_transit', previousStatus: 'out_for_delivery', version: 4 });
        expect(ctx.dispatchEvents.create).toHaveBeenCalledWith(expect.objectContaining({
            clientEventId: eventId, actorUserId: 7, actorType: 'user', occurredAt: expect.any(Date),
            metadata: expect.objectContaining({ previousStatus: 'out_for_delivery', status: 'in_transit', version: 4, lat: -16.5, lng: -68.1, accuracy: 8.4 }),
        }), { manager: ctx.manager });
        expect(ctx.statusPublication.publish).not.toHaveBeenCalled();
        const updateSql = ctx.manager.query.mock.calls.find(([sql]) => sql.includes('UPDATE dispatches'))?.[0] ?? '';
        expect(updateSql).toContain('SET dispatch_status_id = $1, updated_at = now()');
        expect(updateSql).not.toMatch(/version|latitude|longitude|gps/i);
        expect(ctx.events.emit).toHaveBeenCalledWith(DISPATCH_STATUS_CHANGED_EVENT, expect.objectContaining({ status: 'in_transit', previousStatus: 'out_for_delivery' }));
    });

    it('closes the batch and records a system event in the same transaction when no open dispatch remains', async () => {
        const ctx = setup({
            current: DispatchStatusEnum.IN_TRANSIT,
            remaining: [],
        });
        ctx.dataSource.transaction.mockImplementationOnce(async (work: (manager: unknown) => unknown) => {
            const result = await work(ctx.manager);
            expect(ctx.events.emit).not.toHaveBeenCalled();
            return result;
        });

        await ctx.service.update(12, dto(DispatchStatusEnum.DELIVERED), 7);

        const closeIndex = ctx.manager.query.mock.calls.findIndex(([sql]) => String(sql).includes('UPDATE route_batches'));
        const routeEventIndex = ctx.manager.query.mock.calls.findIndex(([sql]) => String(sql).includes("INSERT INTO route_batch_events"));
        expect(closeIndex).toBeGreaterThan(-1);
        expect(routeEventIndex).toBeGreaterThan(closeIndex);
        expect(ctx.manager.query.mock.calls[routeEventIndex]).toMatchObject([
            expect.stringContaining("'closed', NULL, 'system'"),
            [55, 'All route dispatches are outside active states.', JSON.stringify({ dispatchId: 12, dispatchStatus: DispatchStatusEnum.DELIVERED })],
        ]);
        expect(ctx.events.emit).toHaveBeenCalledWith(DISPATCH_STATUS_CHANGED_EVENT, expect.objectContaining({ status: DispatchStatusEnum.DELIVERED }));
    });

    it('keeps the batch in execution while an assigned, out_for_delivery or in_transit dispatch remains', async () => {
        const ctx = setup({ remaining: [{ dispatch_id: 99 }] });

        await ctx.service.update(12, dto(DispatchStatusEnum.IN_TRANSIT), 7);

        expect(ctx.manager.query).toHaveBeenCalledWith(
            expect.stringContaining('ds.name = ANY($2::varchar[])'),
            [55, ['assigned', 'out_for_delivery', 'in_transit']],
        );
        expect(ctx.manager.query.mock.calls.some(([sql]) => String(sql).includes('UPDATE route_batches'))).toBe(false);
        expect(ctx.manager.query.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO route_batch_events'))).toBe(false);
    });

    it('rejects illegal transitions without writing or publishing', async () => {
        const ctx = setup({ current: DispatchStatusEnum.OUT_FOR_DELIVERY });
        await expect(ctx.service.update(12, dto(DispatchStatusEnum.DELIVERED), 7)).rejects.toBeInstanceOf(DispatchStatusConflictException);
        expect(ctx.dispatchEvents.create).not.toHaveBeenCalled();
        expect(ctx.events.emit).not.toHaveBeenCalled();
    });

    it('blocks delivered on a customer pickup (409) but lets it start its stop', async () => {
        const blocked = setup({ current: DispatchStatusEnum.IN_TRANSIT, dispatchType: 'warehouse_return_pickup' });
        await expect(blocked.service.update(12, dto(DispatchStatusEnum.DELIVERED), 7)).rejects.toMatchObject({ response: { error: 'DELIVERED_NOT_ALLOWED_FOR_PICKUP' } });
        expect(blocked.dispatchEvents.create).not.toHaveBeenCalled();
        expect(blocked.events.emit).not.toHaveBeenCalled();

        const started = setup({ current: DispatchStatusEnum.OUT_FOR_DELIVERY, dispatchType: 'warehouse_return_pickup' });
        await expect(started.service.update(12, dto(DispatchStatusEnum.IN_TRANSIT), 7)).resolves.toMatchObject({ status: DispatchStatusEnum.IN_TRANSIT });
    });

    describe('a return pickup the driver could not complete (ST-299.3)', () => {
        const RETURN_CASE = { complaintId: 57, crmCaseId: 'CRM-CASE-1', caseVersion: 3, dispatchId: 482, rmaId: 'RMA-1' };
        const pickup = (options: Parameters<typeof setup>[0] = {}) =>
            setup({ current: DispatchStatusEnum.IN_TRANSIT, dispatchType: 'warehouse_return_pickup', returnCase: RETURN_CASE, ...options });

        it('queues pickup_failed in the same transaction, with the instant of the device and the reason of the incident', async () => {
            const ctx = pickup();
            const body = dto(DispatchStatusEnum.NOT_DELIVERED);

            await ctx.service.update(12, body, 7);

            expect(ctx.complaintUpdates.pickupFailureReason).toHaveBeenCalledWith(ctx.manager, 12);
            expect(ctx.complaintUpdates.notify).toHaveBeenCalledTimes(1);
            expect(ctx.complaintUpdates.notify).toHaveBeenCalledWith(
                ctx.manager, RETURN_CASE, 'pickup_failed', new Date(body.occurredAt), { pickupDispatchId: 12, reasonCode: 'INC_CUST_ABSENT' },
            );
        });

        it('tells Inventory the pickup failed with the same reason, with or without a complaint (ST-308.4), and a delivery that failed tells nobody', async () => {
            const withCase = pickup();
            const body = dto(DispatchStatusEnum.NOT_DELIVERED);
            await withCase.service.update(12, body, 7);
            expect(withCase.returnPickups.publishStatus).toHaveBeenCalledWith(withCase.manager, {
                pickupDispatchId: 12, status: 'pickup_failed', changedAt: new Date(body.occurredAt), reasonCode: 'INC_CUST_ABSENT',
            });

            const withoutCase = pickup({ returnCase: null });
            await withoutCase.service.update(12, dto(DispatchStatusEnum.NOT_DELIVERED), 7);
            expect(withoutCase.returnPickups.publishStatus).toHaveBeenCalledTimes(1);
            expect(withoutCase.complaintUpdates.notify).not.toHaveBeenCalled();

            const delivery = setup({ current: DispatchStatusEnum.IN_TRANSIT });
            await delivery.service.update(12, dto(DispatchStatusEnum.NOT_DELIVERED), 7);
            expect(delivery.returnPickups.publishStatus).not.toHaveBeenCalled();
        });

        it('locks the case before it locks the route batch, the order of the consumers of ST-308.3', async () => {
            const ctx = pickup();

            await ctx.service.update(12, dto(DispatchStatusEnum.NOT_DELIVERED), 7);

            const lockOrder = ctx.complaintUpdates.lockCaseOfPickup.mock.invocationCallOrder[0];
            const batchLockOrder = ctx.manager.query.mock.invocationCallOrder[
                ctx.manager.query.mock.calls.findIndex(([sql]) => String(sql).includes('FROM route_batches WHERE route_batch_id = $1 FOR UPDATE'))
            ];
            expect(lockOrder).toBeLessThan(batchLockOrder);
        });

        it('tells nothing for a pickup that does not come from a complaint', async () => {
            const ctx = pickup({ returnCase: null });

            await ctx.service.update(12, dto(DispatchStatusEnum.NOT_DELIVERED), 7);

            expect(ctx.complaintUpdates.notify).not.toHaveBeenCalled();
        });

        it('tells nothing, and does not even lock the case, when the pickup starts its stop: only a failure is reported', async () => {
            const ctx = pickup({ current: DispatchStatusEnum.OUT_FOR_DELIVERY });

            await ctx.service.update(12, dto(DispatchStatusEnum.IN_TRANSIT), 7);

            expect(ctx.complaintUpdates.lockCaseOfPickup).not.toHaveBeenCalled();
            expect(ctx.complaintUpdates.notify).not.toHaveBeenCalled();
        });

        it('does not look for a case, nor queue anything, for a delivery that was not delivered', async () => {
            const ctx = setup({ current: DispatchStatusEnum.IN_TRANSIT, returnCase: RETURN_CASE });

            await ctx.service.update(12, dto(DispatchStatusEnum.NOT_DELIVERED), 7);

            expect(ctx.complaintUpdates.lockCaseOfPickup).not.toHaveBeenCalled();
            expect(ctx.complaintUpdates.notify).not.toHaveBeenCalled();
        });

        it('a retry of the same event queues nothing again', async () => {
            const ctx = pickup({
                current: DispatchStatusEnum.NOT_DELIVERED,
                previous: { dispatchId: 12, eventType: 'status_changed', createdAt: new Date(), metadata: { previousStatus: 'in_transit' } },
            });

            await ctx.service.update(12, dto(DispatchStatusEnum.NOT_DELIVERED), 7);

            expect(ctx.complaintUpdates.notify).not.toHaveBeenCalled();
        });

        it('fails the transition, and emits nothing, when the update cannot be queued', async () => {
            const ctx = pickup();
            ctx.complaintUpdates.notify.mockRejectedValueOnce(new Error('outbox down'));

            await expect(ctx.service.update(12, dto(DispatchStatusEnum.NOT_DELIVERED), 7)).rejects.toThrow('outbox down');
            expect(ctx.events.emit).not.toHaveBeenCalled();
        });
    });

    it('requires the evidence reference before delivered, without reading any record', async () => {
        const ctx = setup({ current: DispatchStatusEnum.IN_TRANSIT });
        const { evidence: _omitted, ...withoutEvidence } = dto(DispatchStatusEnum.DELIVERED);
        await expect(ctx.service.update(12, withoutEvidence, 7)).rejects.toMatchObject({ response: { error: 'DISPATCH_EVIDENCE_REQUIRED' } });
        expect(ctx.deliveryEvidences.findById).not.toHaveBeenCalled();
        expect(ctx.dispatchEvents.create).not.toHaveBeenCalled();
        expect(ctx.events.emit).not.toHaveBeenCalled();
    });

    it.each([
        ['an unknown evidence id', null, 'DISPATCH_EVIDENCE_NOT_FOUND'],
        ['evidence of another dispatch', storedSignature({ dispatchId: 99 }), 'DISPATCH_EVIDENCE_NOT_FOUND'],
        ['evidence of a type the policy does not allow', storedSignature({ type: 'photo' }), 'DISPATCH_EVIDENCE_TYPE_MISMATCH'],
        ['an incomplete signature', storedSignature({ receiverDocument: null }), 'DISPATCH_EVIDENCE_INCOMPLETE'],
    ])('rejects delivered with %s and writes nothing', async (_name, evidence, code) => {
        const ctx = setup({ current: DispatchStatusEnum.IN_TRANSIT, evidence });
        const rejected = ctx.service.update(12, dto(DispatchStatusEnum.DELIVERED), 7);
        await expect(rejected).rejects.toBeInstanceOf(UnprocessableEntityException);
        await expect(rejected).rejects.toMatchObject({ response: { error: code } });
        expect(ctx.deliveryEvidences.findById).toHaveBeenCalledWith(evidenceId, { manager: ctx.manager });
        expect(ctx.dispatchEvents.create).not.toHaveBeenCalled();
        expect(ctx.statusPublication.publish).not.toHaveBeenCalled();
        expect(ctx.events.emit).not.toHaveBeenCalled();
    });

    it('links the accepted evidence to the delivered event, inside the same transaction', async () => {
        const ctx = setup({ current: DispatchStatusEnum.IN_TRANSIT });
        await ctx.service.update(12, dto(DispatchStatusEnum.DELIVERED), 7);
        expect(ctx.deliveryEvidences.findById).toHaveBeenCalledWith(evidenceId, { manager: ctx.manager });
        expect(ctx.dispatchEvents.create).toHaveBeenCalledWith(expect.objectContaining({
            clientEventId: eventId, metadata: expect.objectContaining({ evidenceId, evidenceType: 'signature' }),
        }), { manager: ctx.manager });
    });

    it('does not look for evidence on other statuses, even if one is sent', async () => {
        const ctx = setup({ current: DispatchStatusEnum.IN_TRANSIT });
        await ctx.service.update(12, { ...dto(DispatchStatusEnum.NOT_DELIVERED), evidence: { evidenceId, type: 'signature' } }, 7);
        expect(ctx.deliveryEvidences.findById).not.toHaveBeenCalled();
        const [{ metadata }] = ctx.dispatchEvents.create.mock.calls[0];
        expect(metadata).not.toHaveProperty('evidenceId');
    });

    it('answers a retry of a delivered event with the original result, without validating or storing anything again', async () => {
        const ctx = setup({
            current: DispatchStatusEnum.DELIVERED, evidence: null,
            previous: { dispatchId: 12, eventType: 'status_changed', createdAt: new Date(), metadata: { previousStatus: 'in_transit' } },
        });
        const result = await ctx.service.update(12, dto(DispatchStatusEnum.DELIVERED), 7);
        expect(result).toMatchObject({ dispatchId: 12, status: 'delivered', previousStatus: 'in_transit' });
        expect(ctx.deliveryEvidences.findById).not.toHaveBeenCalled();
        expect(ctx.dispatchEvents.create).not.toHaveBeenCalled();
        expect(ctx.events.emit).not.toHaveBeenCalled();
    });

    it('writes the departure to the order/dispatch history in the same transaction (ST-69.2)', async () => {
        const ctx = setup();
        await ctx.service.update(12, dto(DispatchStatusEnum.IN_TRANSIT), 7);
        expect(ctx.orderEvents.recordForDispatch).toHaveBeenCalledWith(12, expect.objectContaining({
            actor: { id: 7, role: 'driver' }, action: 'dispatch.departed', previousStatus: 'out_for_delivery', newStatus: 'in_transit', detail: expect.objectContaining({ scope: 'stop' }),
            occurredAt: expect.any(Date),
        }), { manager: ctx.manager });
    });

    it.each([DispatchStatusEnum.DELIVERED, DispatchStatusEnum.NOT_DELIVERED])('writes the delivery result %s to the history, with no batch-closing event of its own (ST-69.2)', async (status) => {
        const ctx = setup({ current: DispatchStatusEnum.IN_TRANSIT });
        await ctx.service.update(12, dto(status), 7);
        expect(ctx.orderEvents.recordForDispatch).toHaveBeenCalledTimes(1);
        expect(ctx.orderEvents.recordForDispatch).toHaveBeenCalledWith(12, expect.objectContaining({
            action: 'dispatch.delivery_result', previousStatus: 'in_transit', newStatus: status,
        }), { manager: ctx.manager });
    });

    it('fails the transition and emits nothing when the history cannot be written (ST-69.2)', async () => {
        const ctx = setup();
        ctx.orderEvents.recordForDispatch.mockRejectedValue(new Error('order_dispatch_events insert failed'));
        await expect(ctx.service.update(12, dto(DispatchStatusEnum.IN_TRANSIT), 7)).rejects.toThrow('insert failed');
        expect(ctx.events.emit).not.toHaveBeenCalled();
    });

    it('queues the delivery result and stores its outbound version with the event in one transaction', async () => {
        const ctx = setup({ current: DispatchStatusEnum.IN_TRANSIT });
        const event = dto(DispatchStatusEnum.DELIVERED);
        await ctx.service.update(12, event, 7);

        expect(ctx.statusPublication.publish).toHaveBeenCalledWith(ctx.manager, expect.objectContaining({
            dispatchId: 12, status: DispatchStatusEnum.DELIVERED, previousStatus: DispatchStatusEnum.IN_TRANSIT,
            occurredAt: new Date(event.occurredAt),
        }));
        expect(ctx.dispatchEvents.create).toHaveBeenCalledWith(expect.objectContaining({
            metadata: expect.objectContaining({ outboundRecordVersion: 1 }),
        }), { manager: ctx.manager });
    });

    it.each([DispatchStatusEnum.DELIVERED, DispatchStatusEnum.NOT_DELIVERED])('sets closed_at to the time %s happened on the device (ST-55.2)', async (status) => {
        const ctx = setup({ current: DispatchStatusEnum.IN_TRANSIT });
        const event = { ...dto(status), occurredAt: new Date(Date.now() - 2 * 60 * 60_000).toISOString() };

        await ctx.service.update(12, event, 7);

        const [sql, args] = ctx.manager.query.mock.calls.find(([text]) => text.includes('UPDATE dispatches'))!;
        expect(sql).toContain('closed_at = $3::timestamptz');
        expect(args[2]).toEqual(new Date(event.occurredAt));
    });

    it('does not set a closing time on a status that is not final', async () => {
        const ctx = setup();

        await ctx.service.update(12, dto(DispatchStatusEnum.IN_TRANSIT), 7);

        const [, args] = ctx.manager.query.mock.calls.find(([text]) => text.includes('UPDATE dispatches'))!;
        expect(args[2]).toBeNull();
    });

    it('returns the current state for a repeated eventId without duplicating writes or emissions', async () => {
        const ctx = setup({
            current: DispatchStatusEnum.IN_TRANSIT,
            previous: { dispatchId: 12, eventType: 'status_changed', createdAt: new Date(), metadata: { previousStatus: 'out_for_delivery' } },
        });
        const result = await ctx.service.update(12, dto(DispatchStatusEnum.IN_TRANSIT), 7);
        expect(result).toMatchObject({ dispatchId: 12, status: 'in_transit', previousStatus: 'out_for_delivery' });
        expect(ctx.dispatchEvents.create).not.toHaveBeenCalled();
        expect(ctx.events.emit).not.toHaveBeenCalled();
    });

    it('returns the current state for a repeated eventId after its batch has closed', async () => {
        const ctx = setup({
            current: DispatchStatusEnum.DELIVERED,
            batchStatus: 'closed',
            previous: { dispatchId: 12, eventType: 'status_changed', createdAt: new Date(), metadata: { previousStatus: 'in_transit' } },
        });
        const result = await ctx.service.update(12, dto(DispatchStatusEnum.DELIVERED), 7);
        expect(result).toMatchObject({ dispatchId: 12, status: 'delivered', previousStatus: 'in_transit' });
        expect(ctx.dispatchEvents.create).not.toHaveBeenCalled();
        expect(ctx.events.emit).not.toHaveBeenCalled();
    });

    it('returns an old repeated event before applying the occurredAt age limit', async () => {
        const ctx = setup({
            current: DispatchStatusEnum.IN_TRANSIT,
            previous: { dispatchId: 12, eventType: 'status_changed', createdAt: new Date(), metadata: { previousStatus: 'out_for_delivery' } },
        });
        const oldEvent = dto(DispatchStatusEnum.IN_TRANSIT);
        oldEvent.occurredAt = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
        await expect(ctx.service.update(12, oldEvent, 7)).resolves.toMatchObject({ status: 'in_transit' });
        expect(ctx.dispatchEvents.create).not.toHaveBeenCalled();
    });

    it('rejects a duplicate eventId reused by a different dispatch', async () => {
        const ctx = setup({ previous: { dispatchId: 90, eventType: 'status_changed', createdAt: new Date(), metadata: {} } });
        await expect(ctx.service.update(12, dto(DispatchStatusEnum.IN_TRANSIT), 7)).rejects.toBeInstanceOf(DispatchStatusConflictException);
    });

    it('rejects older events and a second active dispatch on the same route', async () => {
        const old = setup({ latest: [{ created_at: new Date(Date.now() + 1000) }] });
        await expect(old.service.update(12, dto(DispatchStatusEnum.IN_TRANSIT), 7)).rejects.toBeInstanceOf(DispatchStatusConflictException);

        const busy = setup({ active: [{ dispatch_id: 19 }] });
        await expect(busy.service.update(12, dto(DispatchStatusEnum.IN_TRANSIT), 7)).rejects.toBeInstanceOf(DispatchStatusConflictException);
    });

    it('rejects another driver and a missing dispatch', async () => {
        const other = setup({ batch: [{ id: 55, driver_id: 99, status: 'in_execution' }] });
        await expect(other.service.update(12, dto(DispatchStatusEnum.IN_TRANSIT), 7)).rejects.toBeInstanceOf(ForbiddenException);

        const missing = setup({ identity: [] });
        await expect(missing.service.update(404, dto(DispatchStatusEnum.IN_TRANSIT), 7)).rejects.toBeInstanceOf(DispatchNotFoundException);
    });
});
