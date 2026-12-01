import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import type { ComplaintPublicStatus } from '../utils/complaint-update-message.js';
import { ComplaintUpdateOutboxService, type QueuedComplaintUpdate } from './complaint-update-outbox.service.js';

/** The complaint case a return pickup (RMA) belongs to, read with its row locked (`FOR UPDATE`). */
export interface ReturnCase {
    complaintId: number;
    crmCaseId: string;
    caseVersion: number;
    dispatchId: number;
    rmaId: string;
}

/**
 * States reported by the progress of the return pickup and by the receipt (ST-299.3). The ones that come from the
 * authorization (`authorization_approved`, `authorization_rejected`, `pickup_cancelled`) are queued by ST-308.3 and the
 * ones of the investigation by ES-45, each with its own transaction.
 */
export type ReturnProgressStatus = Extract<
    ComplaintPublicStatus,
    'pickup_planned' | 'picked_up' | 'pickup_failed' | 'receipt_complete' | 'receipt_with_differences' | 'receipt_rejected'
>;

export interface ReturnProgressExtras {
    /** Pickup order in Dispatch; the contract asks for it from `pickup_planned` on, and a receipt may not know it. */
    pickupDispatchId?: number;
    /** Receipt confirmed by Inventory; only for the receipt states. */
    receiptId?: string;
    /** Coded cause; only for `pickup_failed`. */
    reasonCode?: string;
}

interface ReturnCaseRow {
    complaint_id: number;
    crm_case_id: string;
    case_version: number;
    dispatch_id: number;
    rma_id: string;
}

const RETURN_PICKUP_TYPE = 'warehouse_return_pickup';

/** `reasonCode` of the contract (dispatch.delivery_complaint.updated). */
const REASON_CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,39}$/;
export const GENERIC_PICKUP_FAILURE_REASON = 'PICKUP_NOT_COLLECTED';

const RETURN_CASE_COLUMNS = `c.delivery_complaint_case_id AS complaint_id, c.crm_case_id, c.case_version, c.dispatch_id, c.rma_id`;

/**
 * ST-299.3 (ES-299) — tells CRM how the return of an approved RMA advances (pickup planned, collected, failed; receipt).
 * Those changes happen in flows that do not know the complaint (the driver, the planner, the receipt from Inventory), so this
 * service finds the case of the RMA, locks it and queues the update with `ComplaintUpdateOutboxService`.
 *
 * **Lock order: case first, then pickup.** The consumers of ST-308.3 lock the case row and then touch the pickup. A flow that
 * locked the pickup first and the case afterwards would deadlock with them (PostgreSQL aborts one transaction: a driver would
 * get a 500). So every caller takes the case lock with `lockCaseOfPickup` / `lockCaseOfRma` **before** it locks the dispatch,
 * in the transaction that changes the pickup, and passes the result to `notify` once the change is made.
 *
 * Only a case whose authorization is still alive is returned, `approved` or `cancel_pending` (a cancellation asked for and not confirmed
 * yet, ST-308.4: the pickup keeps advancing, and CRM must keep hearing it, until Inventory confirms): a cancelled authorization has no pickup left to report on,
 * and a pickup that does not come from a complaint (an RMA flow without a case) yields `null`, so the caller simply skips CRM.
 */
@Injectable()
export class ComplaintReturnUpdatesService {
    constructor(private readonly updates: ComplaintUpdateOutboxService) {}

    /**
     * Locks the case of the RMA the given return pickup belongs to; `null` when it does not belong to a complaint.
     * With `nowait`, a case that someone else holds is not waited for: the query fails at once with PostgreSQL error `55P03`
     * (`lock_not_available`). It is for a caller that already holds the route and the dispatch, where waiting for the case would
     * invert the lock order and could deadlock.
     */
    async lockCaseOfPickup(manager: EntityManager, pickupDispatchId: number, options: { nowait?: boolean } = {}): Promise<ReturnCase | null> {
        const [row]: ReturnCaseRow[] = await manager.query(
            `SELECT ${RETURN_CASE_COLUMNS}
               FROM delivery_complaint_cases c
               JOIN dispatches p ON p.source_order_ref = c.rma_id
               JOIN dispatch_types t ON t.dispatch_type_id = p.dispatch_type_id
              WHERE p.dispatch_id = $1 AND t.name = $2 AND c.authorization_status IN ('approved', 'cancel_pending')
                FOR UPDATE OF c${options.nowait ? ' NOWAIT' : ''}`,
            [pickupDispatchId, RETURN_PICKUP_TYPE],
        );
        return row ? toReturnCase(row) : null;
    }

    /**
     * True when Inventory cancelled the RMA of this pickup (its case ended `cancelled`). A pickup already in transit is not cancelled
     * under the driver (the coordinator is alerted instead), but he must not collect goods of an RMA that no longer exists.
     * The case is locked by the caller's `lockCaseOfPickup` first or not at all; this is a plain read.
     */
    async isRmaCancelled(manager: EntityManager, pickupDispatchId: number): Promise<boolean> {
        const rows: unknown[] = await manager.query(
            `SELECT 1
               FROM delivery_complaint_cases c
               JOIN dispatches p ON p.source_order_ref = c.rma_id
              WHERE p.dispatch_id = $1 AND c.authorization_status = 'cancelled'`,
            [pickupDispatchId],
        );
        return rows.length > 0;
    }

    /** Locks the case of an RMA by its external id (what a receipt from Inventory carries); `null` when there is none. */
    async lockCaseOfRma(manager: EntityManager, rmaId: string): Promise<ReturnCase | null> {
        const [row]: ReturnCaseRow[] = await manager.query(
            `SELECT ${RETURN_CASE_COLUMNS}
               FROM delivery_complaint_cases c
              WHERE c.rma_id = $1 AND c.authorization_status IN ('approved', 'cancel_pending')
                FOR UPDATE OF c`,
            [rmaId],
        );
        return row ? toReturnCase(row) : null;
    }

    /**
     * Locks, in the order of their ids, the cases of every return pickup of a route batch, and answers them by pickup. A flow that
     * works on a whole batch (the final approval) calls it **before** it locks the batch, which is where the case lock belongs.
     * A pickup that joins the batch after this read has no entry: the caller falls back to `lockCaseOfPickup` for it.
     */
    async lockCasesOfBatchPickups(manager: EntityManager, routeBatchId: number): Promise<Map<number, ReturnCase>> {
        const rows: (ReturnCaseRow & { pickup_dispatch_id: number })[] = await manager.query(
            `SELECT p.dispatch_id AS pickup_dispatch_id, ${RETURN_CASE_COLUMNS}
               FROM delivery_complaint_cases c
               JOIN dispatches p ON p.source_order_ref = c.rma_id
               JOIN dispatch_types t ON t.dispatch_type_id = p.dispatch_type_id
              WHERE p.route_batch_id = $1 AND t.name = $2 AND c.authorization_status IN ('approved', 'cancel_pending')
              ORDER BY c.delivery_complaint_case_id
                FOR UPDATE OF c`,
            [routeBatchId, RETURN_PICKUP_TYPE],
        );
        return new Map(rows.map((row) => [row.pickup_dispatch_id, toReturnCase(row)]));
    }

    /**
     * Coded cause of a pickup the driver could not complete. The status change the driver reports carries no reason, so it is the
     * code of the latest incident of that pickup (`INC-CUST-ABSENT` becomes `INC_CUST_ABSENT`, the shape of the contract); when
     * there is none yet (an incident synced later) or it does not fit the contract, the generic `PICKUP_NOT_COLLECTED`.
     */
    async pickupFailureReason(manager: EntityManager, pickupDispatchId: number): Promise<string> {
        const [row]: { code: string }[] = await manager.query(
            `SELECT r.code
               FROM dispatch_incidents i
               JOIN incident_reasons r ON r.incident_reason_id = i.incident_reason_id
              WHERE i.dispatch_id = $1
              ORDER BY i.created_at DESC
              LIMIT 1`,
            [pickupDispatchId],
        );
        return toPickupFailureReasonCode(row?.code);
    }

    /**
     * Queues the update for the locked case, in the transaction of `manager`. The caller decides when a change really happened
     * (a repeated command or message changes nothing and must not call this), and passes the instant of the fact as
     * `changedAt`. The RMA is added here; the schema decides which status admits which reference.
     */
    async notify(
        manager: EntityManager,
        complaint: ReturnCase,
        status: ReturnProgressStatus,
        changedAt: Date,
        extras: ReturnProgressExtras = {},
    ): Promise<QueuedComplaintUpdate> {
        return await this.updates.record(
            manager,
            { complaintId: complaint.complaintId, crmCaseId: complaint.crmCaseId, caseVersion: complaint.caseVersion, dispatchId: complaint.dispatchId },
            status,
            changedAt,
            { rmaId: complaint.rmaId, ...extras },
        );
    }
}

/**
 * Catalog code of an incident reason (`INC-CUST-ABSENT`) in the shape of the contract (`INC_CUST_ABSENT`); the generic
 * `PICKUP_NOT_COLLECTED` when there is none or it does not fit the pattern.
 */
export function toPickupFailureReasonCode(code: string | undefined): string {
    const normalized = code?.replace(/-/g, '_').toUpperCase();
    return normalized !== undefined && REASON_CODE_PATTERN.test(normalized) ? normalized : GENERIC_PICKUP_FAILURE_REASON;
}

function toReturnCase(row: ReturnCaseRow): ReturnCase {
    return { complaintId: row.complaint_id, crmCaseId: row.crm_case_id, caseVersion: row.case_version, dispatchId: row.dispatch_id, rmaId: row.rma_id };
}
