import { describe, expect, it, vi } from 'vitest';
import { IncidentReasonNotFoundException } from '../../modules/catalog/incident-reasons/exceptions/incident-reason-not-found.exception.js';
import { INCIDENT_REPORTED_EVENT } from '../dispatch-incidents/domain/incident-report.js';
import { ReturnPickupExceptionConflictException, ReturnPickupExceptionInvalidException } from './exceptions/return-pickup-exception.exceptions.js';
import { contractReasonCode, exceptionItems, ReturnPickupExceptionService, RETURN_PICKUP_EXCEPTION_KIND } from './return-pickup-exception.service.js';

describe('contractReasonCode', () => {
    it.each([['INC-CUST-ABSENT', 'INC_CUST_ABSENT'], ['qty_mismatch', 'QTY_MISMATCH'], ['A1', 'A1']])('%s → %s', (code, expected) => {
        expect(contractReasonCode(code)).toBe(expected);
    });

    it.each(['1ABC', 'A', 'WITH SPACE', 'ÑANDÚ', `X${'Y'.repeat(40)}`])('%s does not fit the contract', (code) => {
        expect(contractReasonCode(code)).toBeNull();
    });
});

describe('exceptionItems', () => {
    const invalid = (fn: () => unknown) => {
        try { fn(); } catch (error) { return error as ReturnPickupExceptionInvalidException; }
        throw new Error('it did not throw');
    };

    it('keeps each item with exactly the identifier it came with', () => {
        expect(exceptionItems([
            { packageId: 'PKG-1', expectedQuantity: 2, observedQuantity: 1 },
            { itemCode: 'SKU-9', expectedQuantity: 3, observedQuantity: 0 },
        ], [])).toEqual([
            { packageId: 'PKG-1', expectedQuantity: 2, observedQuantity: 1 },
            { itemCode: 'SKU-9', expectedQuantity: 3, observedQuantity: 0 },
        ]);
    });

    it.each([
        ['both identifiers', { packageId: 'P', itemCode: 'S', expectedQuantity: 1, observedQuantity: 0 }, 'exactly one'],
        ['no identifier', { expectedQuantity: 1, observedQuantity: 0 }, 'exactly one'],
        ['no difference', { packageId: 'P', expectedQuantity: 2, observedQuantity: 2 }, 'no difference'],
    ])('rejects an item with %s', (_name, item, message) => {
        const error = invalid(() => exceptionItems([item], []));
        expect(error.getResponse()).toMatchObject({ error: 'RETURN_PICKUP_EXCEPTION_ITEMS_INVALID' });
        expect(error.message).toContain(message);
    });

    it('rejects a repeated item, and says which one', () => {
        const error = invalid(() => exceptionItems([
            { packageId: 'P', expectedQuantity: 2, observedQuantity: 1 },
            { packageId: 'P', expectedQuantity: 3, observedQuantity: 1 },
        ], []));
        expect(error.message).toContain('items[1] is repeated');
    });

    it('a package and a product with the same text are different items', () => {
        expect(exceptionItems([
            { packageId: 'X', expectedQuantity: 2, observedQuantity: 1 },
            { itemCode: 'X', expectedQuantity: 2, observedQuantity: 1 },
        ], [])).toHaveLength(2);
    });

    it('a packageId must be one of the registered packages when the pickup has them', () => {
        expect(() => exceptionItems([{ packageId: 'PKG-1', expectedQuantity: 2, observedQuantity: 1 }], ['PKG-1'])).not.toThrow();
        expect(invalid(() => exceptionItems([{ packageId: 'PKG-9', expectedQuantity: 2, observedQuantity: 1 }], ['PKG-1'])).message).toContain('not one of the packages');
        // A pickup with no registered packages (an RMA without them) accepts any packageId.
        expect(() => exceptionItems([{ packageId: 'PKG-9', expectedQuantity: 2, observedQuantity: 1 }], [])).not.toThrow();
    });
});

const NOW = new Date('2026-11-29T15:00:00.000Z');
const dto = {
    eventId: '01933b6e-7f2a-7c3d-9a1b-2f8e6c4d5a30', incidentId: '01933b6e-7f2a-7c3d-9a1b-2f8e6c4d5a31', reasonCode: 'INC-QTY-MISMATCH',
    items: [{ packageId: 'PKG-1', expectedQuantity: 2, observedQuantity: 1 }], nextStep: 'await_new_instructions' as const,
    occurredAt: '2026-11-29T14:00:00.000Z', evidenceIds: ['01933b6e-7f2a-7c3d-9a1b-2f8e6c4d5a40'],
};

function build(opts: { dispatch?: object | null; previous?: object | null; reason?: object | null; evidence?: object | null; incidentExists?: boolean } = {}) {
    const dispatch = opts.dispatch === undefined
        ? { dispatch_id: 42, route_batch_id: 5, dispatch_type: 'warehouse_return_pickup', status: 'in_transit', source_order_ref: 'RMA-1', tracking_code: 'DSP-1', custody_received_at: null, arrived_at_warehouse_at: null }
        : opts.dispatch;
    const calls: string[] = [];
    const query = vi.fn(async (sql: string) => {
        if (sql.includes('SELECT route_batch_id FROM dispatches')) return dispatch ? [{ route_batch_id: 5 }] : [];
        if (sql.includes('FROM route_batches')) return [{ route_batch_id: 5, driver_id: 9 }];
        if (sql.includes('FROM dispatches d')) return dispatch ? [dispatch] : [];
        if (sql.includes('FROM dispatch_packages')) return [{ external_package_id: 'PKG-1' }];
        if (sql.includes('FROM incident_reasons')) return opts.reason === null ? [] : [opts.reason ?? { incident_reason_id: 3, code: 'INC-QTY-MISMATCH', criticality: 'high' }];
        return [];
    });
    const dispatchEvents = {
        findByClientEventId: vi.fn(async () => opts.previous ?? null),
        create: vi.fn(async () => { calls.push('event'); }),
    };
    const evidences = { findById: vi.fn(async () => (opts.evidence === undefined ? { dispatchId: 42, type: 'photo', fileUrl: 'https://f/e.jpg' } : opts.evidence)) };
    const incidents = { existsById: vi.fn(async () => opts.incidentExists ?? false), create: vi.fn(async () => { calls.push('incident'); }) };
    const returnPickups = { publishException: vi.fn(async () => { calls.push('publish'); return 4; }) };
    const events = { emit: vi.fn() };
    const dataSource = { transaction: vi.fn(async (work: (m: unknown) => unknown) => await work({ query })) };
    const service = new ReturnPickupExceptionService(dataSource as never, dispatchEvents as never, evidences as never, incidents as never, returnPickups as never, events as never);
    return { service, query, dispatchEvents, evidences, incidents, returnPickups, events, calls };
}

describe('ReturnPickupExceptionService (ST-308.4)', () => {
    it('registers the incident, queues the message and records the event, in that order, and leaves the status alone', async () => {
        const { service, calls, returnPickups, incidents, dispatchEvents } = build();

        const result = await service.report(42, 9, dto, NOW);

        expect(result).toEqual({ dispatchId: 42, incidentId: dto.incidentId, status: 'in_transit', recordVersion: 4, nextStep: 'await_new_instructions', alreadyReported: false });
        expect(calls).toEqual(['incident', 'publish', 'event']);
        expect(incidents.create).toHaveBeenCalledWith(expect.objectContaining({ id: dto.incidentId, dispatchId: 42, incidentReasonId: 3 }), expect.anything());
        expect(returnPickups.publishException).toHaveBeenCalledWith(expect.anything(), {
            pickupDispatchId: 42, incidentId: dto.incidentId, reasonCode: 'INC_QTY_MISMATCH', items: dto.items, evidenceRefs: dto.evidenceIds,
            nextStep: 'await_new_instructions', reportedAt: new Date(dto.occurredAt),
        });
        expect(dispatchEvents.create).toHaveBeenCalledWith(
            expect.objectContaining({ eventType: RETURN_PICKUP_EXCEPTION_KIND, clientEventId: dto.eventId, actorUserId: 9, metadata: expect.objectContaining({ kind: RETURN_PICKUP_EXCEPTION_KIND, recordVersion: 4, reasonCode: 'INC-QTY-MISMATCH' }) }),
            expect.anything(),
        );
    });

    it('alerts the coordinators with the incident after the commit, never before', async () => {
        const { service, events, calls } = build();
        events.emit.mockImplementation(() => { calls.push('emit'); });

        await service.report(42, 9, dto, NOW);

        expect(events.emit).toHaveBeenCalledWith(INCIDENT_REPORTED_EVENT, {
            dispatchId: 42, incidentId: dto.incidentId, reasonCode: 'INC-QTY-MISMATCH', reportedAt: dto.occurredAt, criticality: 'high',
        });
        expect(calls[calls.length - 1]).toBe('emit');
    });

    it('a failing listener does not turn the committed answer into an error', async () => {
        const { service, events } = build();
        events.emit.mockImplementation(() => { throw new Error('socket down'); });

        await expect(service.report(42, 9, dto, NOW)).resolves.toMatchObject({ alreadyReported: false });
    });

    it('a retry of the same eventId answers the original result and writes, sends and alerts nothing', async () => {
        const { service, calls, events } = build({ previous: { dispatchId: 42, metadata: { kind: RETURN_PICKUP_EXCEPTION_KIND, incidentId: dto.incidentId, recordVersion: 4, nextStep: 'request_cancellation' } } });

        const result = await service.report(42, 9, dto, NOW);

        expect(result).toEqual({ dispatchId: 42, incidentId: dto.incidentId, status: 'in_transit', recordVersion: 4, nextStep: 'request_cancellation', alreadyReported: true });
        expect(calls).toEqual([]);
        expect(events.emit).not.toHaveBeenCalled();
    });

    it.each([
        ['another dispatch', { dispatchId: 99, metadata: { kind: RETURN_PICKUP_EXCEPTION_KIND } }],
        ['another kind of event', { dispatchId: 42, metadata: { kind: 'return_pickup_collection' } }],
    ])('an eventId used by %s is refused', async (_name, previous) => {
        const { service, calls } = build({ previous });

        await expect(service.report(42, 9, dto, NOW)).rejects.toMatchObject({ response: { error: 'EVENT_ID_ALREADY_USED' } });
        expect(calls).toEqual([]);
    });

    it.each([
        ['assigned', 'RMA-1', 'RETURN_PICKUP_EXCEPTION_NOT_ALLOWED'],
        ['picked_up_in_transit', 'MANUAL-DSP-1', 'RETURN_PICKUP_HAS_NO_RMA'],
    ])('a pickup in %s with ref %s answers %s and writes nothing', async (status, ref, code) => {
        const { service, calls, query } = build({ dispatch: { dispatch_id: 42, route_batch_id: 5, dispatch_type: 'warehouse_return_pickup', status, source_order_ref: ref } });

        const error = await service.report(42, 9, dto, NOW).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(ReturnPickupExceptionConflictException);
        expect((error as ReturnPickupExceptionConflictException).getResponse()).toMatchObject({ error: code });
        expect(calls).toEqual([]);
        expect(query.mock.calls.some(([sql]) => String(sql).includes('INSERT') || String(sql).includes('UPDATE dispatches SET'))).toBe(false);
    });

    it('a dispatch that is not a return pickup answers 409 before anything else', async () => {
        const { service, incidents } = build({ dispatch: { dispatch_id: 42, route_batch_id: 5, dispatch_type: 'delivery', status: 'in_transit', source_order_ref: 'SO-1' } });

        await expect(service.report(42, 9, dto, NOW)).rejects.toMatchObject({ response: { error: 'DISPATCH_NOT_RETURN_PICKUP' } });
        expect(incidents.existsById).not.toHaveBeenCalled();
    });

    it('an unknown reason, a foreign evidence and a reused incidentId are refused before the incident is written', async () => {
        const unknownReason = build({ reason: null });
        await expect(unknownReason.service.report(42, 9, dto, NOW)).rejects.toBeInstanceOf(IncidentReasonNotFoundException);
        const foreignEvidence = build({ evidence: { dispatchId: 99, type: 'photo', fileUrl: 'https://f/e.jpg' } });
        await expect(foreignEvidence.service.report(42, 9, dto, NOW)).rejects.toMatchObject({ response: { error: 'RETURN_PICKUP_EXCEPTION_EVIDENCE_INVALID' } });
        const reused = build({ incidentExists: true });
        await expect(reused.service.report(42, 9, dto, NOW)).rejects.toMatchObject({ response: { error: 'INCIDENT_ID_ALREADY_USED' } });

        for (const attempt of [unknownReason, foreignEvidence, reused]) {
            expect(attempt.incidents.create).not.toHaveBeenCalled();
            expect(attempt.returnPickups.publishException).not.toHaveBeenCalled();
        }
    });

    it('a reason whose code cannot be sent to Inventory is refused (422), not sent in a broken shape', async () => {
        const { service, incidents } = build({ reason: { incident_reason_id: 3, code: '1-bad code', criticality: 'low' } });

        await expect(service.report(42, 9, dto, NOW)).rejects.toMatchObject({ response: { error: 'RETURN_PICKUP_EXCEPTION_REASON_INVALID' } });
        expect(incidents.create).not.toHaveBeenCalled();
    });

    it('an occurredAt in the future or too old is refused (422)', async () => {
        const { service } = build();

        for (const occurredAt of ['2026-11-29T20:00:00.000Z', '2026-09-01T00:00:00.000Z']) {
            await expect(service.report(42, 9, { ...dto, occurredAt }, NOW)).rejects.toMatchObject({ response: { error: 'RETURN_PICKUP_EXCEPTION_TIME_INVALID' } });
        }
    });
});
