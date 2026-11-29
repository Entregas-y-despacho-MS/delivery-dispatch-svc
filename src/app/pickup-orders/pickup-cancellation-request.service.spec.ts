import { describe, expect, it, vi } from 'vitest';
import { DispatchNotFoundException } from '../../modules/dispatch/dispatches/exceptions/dispatch-not-found.exception.js';
import { DispatchCancelNotAllowedException, DispatchTypeNotSupportedException, RmaCancellationNotRequestableException } from '../dispatch-reschedule/exceptions/index.js';
import { PickupCancellationRequestService } from './pickup-cancellation-request.service.js';

const NOW = new Date('2026-11-29T15:00:00.000Z');
const dto = { reason: 'The customer withdrew the request.' };
const AUTH_ID = '0199f8c0-0000-7000-8000-0000000000aa';
const REQUEST_ID = '0199f8c0-0000-7000-8000-0000000000bb';

const complaint = (overrides: Record<string, unknown> = {}) => ({
    delivery_complaint_case_id: 7, crm_case_id: 'CRM-9', dispatch_id: 55, authorization_request_id: AUTH_ID, rma_id: 'RMA-1',
    authorization_status: 'approved', cancellation_request_id: null, cancellation_requested_at: null, cancellation_reason_code: null, ...overrides,
});

function build(opts: { pre?: { rma_id: string; type: string } | null; complaint?: object | null; status?: string } = {}) {
    const pre = opts.pre === undefined ? { rma_id: 'RMA-1', type: 'warehouse_return_pickup' } : opts.pre;
    const query = vi.fn(async (sql: string, _params?: unknown[]) => {
        if (sql.includes('FROM dispatches d JOIN dispatch_types')) return pre ? [pre] : [];
        if (sql.includes('FROM delivery_complaint_cases')) return opts.complaint === null ? [] : [opts.complaint ?? complaint()];
        return [];
    });
    const order: string[] = [];
    const locks = { lock: vi.fn(async () => { order.push('dispatch'); return { dispatch: { id: 42, status: opts.status ?? 'pickup_scheduled' }, batch: null }; }) };
    const returnPickups = { publishCancelRequested: vi.fn(async () => { order.push('publish'); return { cancellationRequestId: REQUEST_ID, recordVersion: 1 }; }) };
    const dispatchEvents = { create: vi.fn().mockResolvedValue(undefined) };
    const manager = { query };
    const dataSource = { transaction: vi.fn(async (work: (m: unknown) => unknown) => await work(manager)) };
    const service = new PickupCancellationRequestService(dataSource as never, locks as never, returnPickups as never, dispatchEvents as never);
    return { service, query, locks, returnPickups, dispatchEvents, order };
}
const writes = (query: ReturnType<typeof build>['query']) => query.mock.calls.filter(([sql]) => String(sql).includes('UPDATE delivery_complaint_cases'));

describe('PickupCancellationRequestService (ST-308.4)', () => {
    it('publishes cancel_requested, marks the case cancel_pending and does not cancel the pickup', async () => {
        const { service, query, returnPickups, dispatchEvents } = build();

        const result = await service.request(42, dto, 7, NOW);

        expect(result).toEqual({
            dispatchId: 42, cancellationStatus: 'cancel_pending', pickupStatus: 'pickup_scheduled', cancellationRequestId: REQUEST_ID,
            reasonCode: 'COORD_CANCELLED', requestedAt: NOW.toISOString(), alreadyRequested: false,
        });
        expect(returnPickups.publishCancelRequested).toHaveBeenCalledWith(expect.anything(), {
            complaint: { authorizationRequestId: AUTH_ID, complaintId: 7, crmCaseId: 'CRM-9', dispatchId: 55, rmaId: 'RMA-1' },
            pickupDispatchId: 42, reasonCode: 'COORD_CANCELLED', requestedAt: NOW,
        });
        const [update] = writes(query);
        expect(String(update[0])).toContain("authorization_status = 'cancel_pending'");
        expect(update[1]).toEqual([7, REQUEST_ID, NOW, 'COORD_CANCELLED', 1]);
        expect(query.mock.calls.some(([sql]) => String(sql).includes('UPDATE dispatches'))).toBe(false);
        expect(dispatchEvents.create).toHaveBeenCalledWith(
            expect.objectContaining({ eventType: 'cancel_requested', actorUserId: 7, actorType: 'user', reason: dto.reason, metadata: expect.objectContaining({ cancellationRequestId: REQUEST_ID, rmaId: 'RMA-1' }) }),
            expect.anything(),
        );
    });

    it('locks the complaint case first, then the dispatch, and only then publishes (the order of the whole system)', async () => {
        const { service, query, order } = build();
        query.mockImplementation(async (sql: string) => {
            if (sql.includes('FROM dispatches d JOIN dispatch_types')) return [{ rma_id: 'RMA-1', type: 'warehouse_return_pickup' }];
            if (sql.includes('FROM delivery_complaint_cases')) { order.push('case'); return [complaint()]; }
            return [];
        });

        await service.request(42, dto, 7, NOW);

        expect(order).toEqual(['case', 'dispatch', 'publish']);
        const caseLock = query.mock.calls.find(([sql]) => String(sql).includes('FROM delivery_complaint_cases'));
        expect(String(caseLock![0])).toContain('FOR UPDATE');
    });

    it.each(['pickup_scheduled', 'address_review', 'in_planning', 'assigned', 'out_for_delivery', 'incident', 'not_delivered'])('a pickup in %s can be asked', async (status) => {
        const { service } = build({ status });

        await expect(service.request(42, dto, 7, NOW)).resolves.toMatchObject({ pickupStatus: status, alreadyRequested: false });
    });

    it.each(['in_transit', 'picked_up_in_transit', 'returned_to_warehouse', 'cancelled'])('a pickup in %s answers 409 and sends nothing', async (status) => {
        const { service, query, returnPickups } = build({ status });

        await expect(service.request(42, dto, 7, NOW)).rejects.toBeInstanceOf(DispatchCancelNotAllowedException);

        expect(returnPickups.publishCancelRequested).not.toHaveBeenCalled();
        expect(writes(query)).toHaveLength(0);
    });

    it('asking again answers the first request and sends nothing more', async () => {
        const first = new Date('2026-11-29T14:00:00.000Z');
        const { service, query, returnPickups, dispatchEvents } = build({
            complaint: complaint({ authorization_status: 'cancel_pending', cancellation_request_id: REQUEST_ID, cancellation_requested_at: first, cancellation_reason_code: 'COORD_CANCELLED' }),
        });

        const result = await service.request(42, dto, 7, NOW);

        expect(result).toMatchObject({ cancellationRequestId: REQUEST_ID, requestedAt: first.toISOString(), alreadyRequested: true, cancellationStatus: 'cancel_pending' });
        expect(returnPickups.publishCancelRequested).not.toHaveBeenCalled();
        expect(dispatchEvents.create).not.toHaveBeenCalled();
        expect(writes(query)).toHaveLength(0);
    });

    it('a pickup that is not the one of an approved RMA of a complaint is not requestable (it is cancelled directly)', async () => {
        const { service, returnPickups, locks } = build({ complaint: null });

        await expect(service.request(42, dto, 7, NOW)).rejects.toBeInstanceOf(RmaCancellationNotRequestableException);

        expect(returnPickups.publishCancelRequested).not.toHaveBeenCalled();
        expect(locks.lock).not.toHaveBeenCalled();
    });

    it('refuses a dispatch that is not a return pickup, and one that does not exist', async () => {
        await expect(build({ pre: { rma_id: 'SO-1', type: 'delivery' } }).service.request(42, dto, 7, NOW)).rejects.toBeInstanceOf(DispatchTypeNotSupportedException);
        await expect(build({ pre: null }).service.request(42, dto, 7, NOW)).rejects.toBeInstanceOf(DispatchNotFoundException);
    });
});
