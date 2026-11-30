import type { EntityManager } from 'typeorm';
import { SupplierPickupConflictException } from '../supplier-pickup/exceptions/supplier-pickup.exception.js';

/** Discriminator in `dispatch_events.metadata`, so an eventId of another event cannot be replayed as this one. */
export const RETURN_PICKUP_EXCEPTION_KIND = 'return_pickup_exception';

/** The version of the RMA that Despachos has applied or received last, or 0 when it has none. */
export async function currentRmaRecordVersion(manager: EntityManager, rmaId: string): Promise<number> {
    const [row]: ({ last_record_version: string } | undefined)[] = await manager.query(
        `SELECT last_record_version FROM rma_sync_states WHERE rma_id = $1`, [rmaId],
    );
    return Number(row?.last_record_version ?? 0);
}

/**
 * A difference reported to Inventory stays open until Inventory answers with a newer version of the RMA (its instruction, or
 * its cancellation). Any newer version closes it, also one that a pickup already on the street cannot apply (the coordinator
 * is alerted of that one). While it is open, the goods cannot be registered as collected nor as arrived at the warehouse.
 * Throws 409 `RETURN_PICKUP_AWAITING_INSTRUCTION`. The caller must hold the lock of the dispatch.
 */
export async function assertNoOpenReturnPickupException(manager: EntityManager, dispatchId: number): Promise<void> {
    const open: unknown[] = await manager.query(
        `SELECT 1
           FROM dispatch_events e
           JOIN dispatches d USING (dispatch_id)
           LEFT JOIN rma_sync_states s ON s.rma_id = d.source_order_ref
          WHERE e.dispatch_id = $1 AND e.event_type = $2
            AND (e.metadata->>'rmaRecordVersion')::bigint >= COALESCE(s.last_record_version, 0)
          LIMIT 1`,
        [dispatchId, RETURN_PICKUP_EXCEPTION_KIND],
    );
    if (open.length > 0) {
        throw new SupplierPickupConflictException(
            'RETURN_PICKUP_AWAITING_INSTRUCTION',
            'A difference was reported for this pickup: wait for the new instruction from Inventory before going on.',
        );
    }
}
