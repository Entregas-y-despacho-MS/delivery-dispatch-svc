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
 * Only a case whose authorization is still `approved` is returned: a cancelled authorization has no pickup left to report on,
 * and a pickup that does not come from a complaint (an RMA flow without a case) yields `null`, so the caller simply skips CRM.
 */
@Injectable()
export class ComplaintReturnUpdatesService {
    constructor(private readonly updates: ComplaintUpdateOutboxService) {}

    /** Locks the case of the RMA the given return pickup belongs to; `null` when it does not belong to a complaint. */
    async lockCaseOfPickup(manager: EntityManager, pickupDispatchId: number): Promise<ReturnCase | null> {
        const [row]: ReturnCaseRow[] = await manager.query(
            `SELECT ${RETURN_CASE_COLUMNS}
               FROM delivery_complaint_cases c
               JOIN dispatches p ON p.source_order_ref = c.rma_id
               JOIN dispatch_types t ON t.dispatch_type_id = p.dispatch_type_id
              WHERE p.dispatch_id = $1 AND t.name = $2 AND c.authorization_status = 'approved'
                FOR UPDATE OF c`,
            [pickupDispatchId, RETURN_PICKUP_TYPE],
        );
        return row ? toReturnCase(row) : null;
    }

    /** Locks the case of an RMA by its external id (what a receipt from Inventory carries); `null` when there is none. */
    async lockCaseOfRma(manager: EntityManager, rmaId: string): Promise<ReturnCase | null> {
        const [row]: ReturnCaseRow[] = await manager.query(
            `SELECT ${RETURN_CASE_COLUMNS}
               FROM delivery_complaint_cases c
              WHERE c.rma_id = $1 AND c.authorization_status = 'approved'
                FOR UPDATE OF c`,
            [rmaId],
        );
        return row ? toReturnCase(row) : null;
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

function toReturnCase(row: ReturnCaseRow): ReturnCase {
    return { complaintId: row.complaint_id, crmCaseId: row.crm_case_id, caseVersion: row.case_version, dispatchId: row.dispatch_id, rmaId: row.rma_id };
}
