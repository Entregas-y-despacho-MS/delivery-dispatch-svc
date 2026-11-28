import { describe, expect, it, vi } from 'vitest';
import type { EntityManager } from 'typeorm';
import { RejectedMessageException } from '../../../../plugins/messaging/exceptions/rejected-message.exception.js';
import type { RmaPickupCancelledData } from '../domain/rma-pickup-message.types.js';
import { PickupOrderService } from './pickup-order.service.js';

const data: RmaPickupCancelledData = {
    rmaId: 'RMA-1',
    recordVersion: 3,
    cancelledAt: '2026-11-28T16:00:00Z',
    reasonCode: 'CUSTOMER_WITHDREW',
    cancellationRequestId: '0199f8c0-0000-7000-8000-0000000000bb',
};

interface Stop {
    dispatch_id: number;
    route_batch_id: number | null;
    status: string;
    version: number;
}

function manager(stop: Stop | null) {
    const query = vi.fn(async (sql: string, _params?: unknown[]) => (sql.includes('FROM dispatches d') && sql.includes('FOR UPDATE') && stop ? [stop] : []));
    return { query, options: { manager: { query } as unknown as EntityManager } };
}
const sqlOf = (query: ReturnType<typeof manager>['query'], fragment: string) => query.mock.calls.filter(([sql]) => String(sql).includes(fragment));

describe('PickupOrderService.cancelFromRma (ST-308.3)', () => {
    const service = new PickupOrderService();

    it.each(['pickup_scheduled', 'address_review'])('cancels the stop of the RMA when it is %s and not in a route batch', async (status) => {
        const { query, options } = manager({ dispatch_id: 40, route_batch_id: null, status, version: 2 });

        const outcome = await service.cancelFromRma(data, options);

        expect(outcome).toEqual({ kind: 'cancelled', dispatchId: 40, previousStatus: status, version: 2 });
        const [update] = sqlOf(query, 'UPDATE dispatches');
        expect(String(update[0])).toContain("name = 'cancelled'");
        expect(update[1]).toEqual([40]);
        const [event] = sqlOf(query, 'INSERT INTO dispatch_events');
        expect(String(event[0])).toContain('cancelled_from_rma');
        expect(JSON.parse(event[1]![1] as string)).toMatchObject({
            source: 'inventory', rmaId: 'RMA-1', recordVersion: 3, reasonCode: 'CUSTOMER_WITHDREW',
            cancellationRequestId: data.cancellationRequestId, previousStatus: status,
        });
    });

    it('does not cancel a stop that is already in a route batch: it alerts the coordinator', async () => {
        const { query, options } = manager({ dispatch_id: 40, route_batch_id: 5, status: 'pickup_scheduled', version: 2 });

        const outcome = await service.cancelFromRma(data, options);

        expect(outcome).toEqual({ kind: 'attention_required', dispatchId: 40, status: 'pickup_scheduled' });
        expect(sqlOf(query, 'UPDATE dispatches')).toHaveLength(0);
        const [event] = sqlOf(query, 'INSERT INTO dispatch_events');
        expect(String(event[0])).toContain('change_requires_attention');
        expect(JSON.parse(event[1]![1] as string)).toMatchObject({ source: 'inventory', rmaId: 'RMA-1', changeType: 'rma_cancelled', recordVersion: 3 });
        const [audit] = sqlOf(query, 'INSERT INTO audit_logs');
        expect(audit[1]![0]).toBe('rma_pickup_cancel_requires_coordinator');
    });

    it.each(['picked_up_in_transit', 'returned_to_warehouse', 'failed'])('does not cancel a stop in %s: it alerts the coordinator', async (status) => {
        const { query, options } = manager({ dispatch_id: 40, route_batch_id: null, status, version: 2 });

        const outcome = await service.cancelFromRma(data, options);

        expect(outcome).toMatchObject({ kind: 'attention_required', status });
        expect(sqlOf(query, 'UPDATE dispatches')).toHaveLength(0);
    });

    it('a stop that is already cancelled stays as it is, without events or alerts', async () => {
        const { query, options } = manager({ dispatch_id: 40, route_batch_id: null, status: 'cancelled', version: 2 });

        expect(await service.cancelFromRma(data, options)).toEqual({ kind: 'already_cancelled', dispatchId: 40 });
        expect(sqlOf(query, 'UPDATE')).toHaveLength(1); // only the FOR UPDATE lookup
        expect(sqlOf(query, 'INSERT INTO')).toHaveLength(0);
    });

    it('rejects the reserved MANUAL- prefix before it can match a pickup registered by hand', async () => {
        const { query, options } = manager({ dispatch_id: 40, route_batch_id: null, status: 'pickup_scheduled', version: 2 });

        const error = await service.cancelFromRma({ ...data, rmaId: 'MANUAL-DSP-2026-00001' }, options).catch((e: unknown) => e);

        expect((error as RejectedMessageException).reasonCode).toBe('reserved_rma_prefix');
        expect(query).not.toHaveBeenCalled();
    });

    it('rejects an RMA that has no stop, before writing anything', async () => {
        const { query, options } = manager(null);

        const error = await service.cancelFromRma(data, options).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(RejectedMessageException);
        expect((error as RejectedMessageException).reasonCode).toBe('unknown_rma');
        expect(sqlOf(query, 'INSERT INTO')).toHaveLength(0);
    });

    it('never touches the evidence, the attempts or the receipt of the stop', async () => {
        const { query, options } = manager({ dispatch_id: 40, route_batch_id: null, status: 'pickup_scheduled', version: 2 });

        await service.cancelFromRma(data, options);

        const written = query.mock.calls.map(([sql]) => String(sql)).join('\n');
        expect(written).not.toMatch(/delivery_evidences|delivery_attempts|warehouse_receipt|dispatch_packages/);
    });
});
