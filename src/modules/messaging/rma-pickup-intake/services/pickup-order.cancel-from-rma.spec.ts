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

/** The stop is found by its RMA; the cancellation itself is `DispatchCancelService.cancelByInventory`, tested on its own. */
function setup(found: boolean, outcome: object = { kind: 'cancelled', dispatchId: 40, previousStatus: 'pickup_scheduled', version: 2 }) {
    const query = vi.fn(async (sql: string, _params?: unknown[]) => (sql.includes('FROM dispatches d') && found ? [{ dispatch_id: 40 }] : []));
    const cancellations = { cancelByInventory: vi.fn().mockResolvedValue(outcome) };
    return { service: new PickupOrderService(cancellations as never), query, cancellations, options: { manager: { query } as unknown as EntityManager } };
}
const sqlOf = (query: ReturnType<typeof setup>['query'], fragment: string) => query.mock.calls.filter(([sql]) => String(sql).includes(fragment));

describe('PickupOrderService.cancelFromRma (ST-308.4)', () => {
    it('finds the stop of the RMA without locking it and hands the cancellation to the service that takes the locks in order', async () => {
        const { service, query, cancellations, options } = setup(true);

        const outcome = await service.cancelFromRma(data, options);

        expect(outcome).toEqual({ kind: 'cancelled', dispatchId: 40, previousStatus: 'pickup_scheduled', version: 2 });
        const [lookup] = sqlOf(query, 'FROM dispatches d');
        expect(String(lookup[0])).not.toMatch(/FOR UPDATE/i);
        expect(lookup[1]).toEqual(['RMA-1']);
        expect(cancellations.cancelByInventory).toHaveBeenCalledWith(options.manager, 40, {
            rmaId: 'RMA-1', reasonCode: 'CUSTOMER_WITHDREW', occurredAt: new Date('2026-11-28T16:00:00Z'), recordVersion: 3, cancellationRequestId: data.cancellationRequestId,
        });
        expect(sqlOf(query, 'INSERT INTO')).toHaveLength(0);
    });

    it('passes no cancellation request when the message has none (Inventory cancels on its own)', async () => {
        const { service, cancellations, options } = setup(true);

        await service.cancelFromRma({ ...data, cancellationRequestId: undefined }, options);

        expect(cancellations.cancelByInventory).toHaveBeenCalledWith(options.manager, 40, expect.objectContaining({ cancellationRequestId: null }));
    });

    it('a stop that cannot be cancelled alerts the coordinator and changes nothing else', async () => {
        const { service, query, options } = setup(true, { kind: 'attention_required', dispatchId: 40, status: 'in_transit' });

        const outcome = await service.cancelFromRma(data, options);

        expect(outcome).toEqual({ kind: 'attention_required', dispatchId: 40, status: 'in_transit' });
        const [event] = sqlOf(query, 'INSERT INTO dispatch_events');
        expect(String(event[0])).toContain('change_requires_attention');
        expect(JSON.parse(event[1]![1] as string)).toMatchObject({ source: 'inventory', rmaId: 'RMA-1', changeType: 'rma_cancelled', recordVersion: 3, status: 'in_transit' });
        const [audit] = sqlOf(query, 'INSERT INTO audit_logs');
        expect(audit[1]![0]).toBe('rma_pickup_cancel_requires_coordinator');
        expect(sqlOf(query, 'UPDATE dispatches')).toHaveLength(0);
    });

    it('a stop that is already cancelled stays as it is, without events or alerts', async () => {
        const { service, query, options } = setup(true, { kind: 'already_cancelled', dispatchId: 40 });

        expect(await service.cancelFromRma(data, options)).toEqual({ kind: 'already_cancelled', dispatchId: 40 });
        expect(sqlOf(query, 'INSERT INTO')).toHaveLength(0);
    });

    it('rejects the reserved MANUAL- prefix before it can match a pickup registered by hand', async () => {
        const { service, query, cancellations, options } = setup(true);

        const error = await service.cancelFromRma({ ...data, rmaId: 'MANUAL-DSP-2026-00001' }, options).catch((e: unknown) => e);

        expect((error as RejectedMessageException).reasonCode).toBe('reserved_rma_prefix');
        expect(query).not.toHaveBeenCalled();
        expect(cancellations.cancelByInventory).not.toHaveBeenCalled();
    });

    it('rejects an RMA that has no stop, before writing anything', async () => {
        const { service, query, cancellations, options } = setup(false);

        const error = await service.cancelFromRma(data, options).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(RejectedMessageException);
        expect((error as RejectedMessageException).reasonCode).toBe('unknown_rma');
        expect(cancellations.cancelByInventory).not.toHaveBeenCalled();
        expect(sqlOf(query, 'INSERT INTO')).toHaveLength(0);
    });
});
