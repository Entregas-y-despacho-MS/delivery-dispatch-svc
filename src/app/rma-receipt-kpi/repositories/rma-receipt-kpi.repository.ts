import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { FROM_TS, TO_TS } from '../../delivery-promise/repositories/delivery-promise.sql.js';

/** Filters of the RMA cohort. `from` and `to` are Bolivia days (`YYYY-MM-DD`), both included; the caller has validated the range. */
export interface RmaReceiptQuery {
    from: string;
    to: string;
    warehouseId?: number;
    zoneId?: number;
    /** Current status of the return pickup. */
    status?: string;
}

/** The raw facts of one RMA. Nothing is classified here: the rows go to `classifyRmaCycle`. */
export interface RmaCycleRow {
    rmaId: string;
    pickupDispatchId: number | null;
    pickupStatus: string | null;
    approvedAt: Date | null;
    pickedUpAt: Date | null;
    receiptId: string | null;
    receivedAt: Date | null;
    receivedResult: string | null;
    /** `applied`, or `orphan` when the receipt could not be applied to a pickup. */
    receivedStatus: string | null;
    receiptCorrected: boolean;
    crmCaseId: string | null;
    cancelledAt: Date | null;
    cancellationSource: string | null;
}

/**
 * RMA of `rma_return_cycles` (ST-387.1) placed in the range by the moment of its own clock: a received one by its physical
 * receipt (`received_at`), one that has not been received by its approval (`approved_at`), so an open case does not disappear.
 * Parameters: `$1` from, `$2` to (Bolivia days), `$3` destination warehouse id, `$4` zone id, `$5` current status of the pickup
 * (the last three may be NULL = no filter). A warehouse, zone or status filter leaves out the receipts that match no pickup
 * (`orphan`), because they have no dispatch to filter by.
 */
export const RMA_CYCLE_ROWS_SQL = `
    SELECT c.rma_id, c.pickup_dispatch_id, c.pickup_status, c.approved_at, c.picked_up_at,
           c.receipt_id, c.received_at, c.received_result, c.received_status, COALESCE(c.receipt_corrected, FALSE) AS receipt_corrected,
           c.crm_case_id, c.cancelled_at, c.cancellation_source
      FROM rma_return_cycles c
      LEFT JOIN dispatches d ON d.dispatch_id = c.pickup_dispatch_id
     WHERE COALESCE(c.received_at, c.approved_at) >= ${FROM_TS}
       AND COALESCE(c.received_at, c.approved_at) < ${TO_TS}
       AND ($3::int IS NULL OR d.destination_warehouse_id = $3::int)
       AND ($4::int IS NULL OR d.delivery_zone_id = $4::int)
       AND ($5::text IS NULL OR c.pickup_status = $5::text)
     ORDER BY COALESCE(c.received_at, c.approved_at), c.rma_id`;

interface RawRow {
    rma_id: string;
    pickup_dispatch_id: number | null;
    pickup_status: string | null;
    approved_at: Date | null;
    picked_up_at: Date | null;
    receipt_id: string | null;
    received_at: Date | null;
    received_result: string | null;
    received_status: string | null;
    receipt_corrected: boolean;
    crm_case_id: string | null;
    cancelled_at: Date | null;
    cancellation_source: string | null;
}

@Injectable()
export class RmaReceiptKpiRepository {
    constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

    async findCycles(query: RmaReceiptQuery): Promise<RmaCycleRow[]> {
        const rows: RawRow[] = await this.dataSource.query(RMA_CYCLE_ROWS_SQL, [
            query.from, query.to, query.warehouseId ?? null, query.zoneId ?? null, query.status ?? null,
        ]);
        return rows.map((row) => ({
            rmaId: row.rma_id,
            pickupDispatchId: row.pickup_dispatch_id,
            pickupStatus: row.pickup_status,
            approvedAt: row.approved_at,
            pickedUpAt: row.picked_up_at,
            receiptId: row.receipt_id,
            receivedAt: row.received_at,
            receivedResult: row.received_result,
            receivedStatus: row.received_status,
            receiptCorrected: row.receipt_corrected,
            crmCaseId: row.crm_case_id,
            cancelledAt: row.cancelled_at,
            cancellationSource: row.cancellation_source,
        }));
    }
}
