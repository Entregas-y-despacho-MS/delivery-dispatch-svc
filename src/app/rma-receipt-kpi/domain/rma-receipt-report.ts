import type { RmaCycleRow } from '../repositories/rma-receipt-kpi.repository.js';
import {
    buildRmaReceiptMetrics,
    classifyRmaCycle,
    daysBetween,
    RmaCycleCategory as C,
    unresolvedAgeDays,
    type RmaCaseSample,
    type RmaReceiptMetrics,
} from './rma-cycle.js';

/** The order of the detail: what is stuck first (failed, open, cancelled), then the received ones and the cases that cannot be measured. */
const DETAIL_ORDER: readonly C[] = [C.FAILED, C.OPEN, C.CANCELLED, C.RECEIVED_WITHOUT_APPROVAL, C.INCONSISTENT_DATES, C.RECEIVED];

export interface ClassifiedRma extends RmaCycleRow {
    category: C;
    /** Received: days from approval to receipt. Not received: age in days. `null` when it cannot be measured. */
    days: number | null;
}

export interface RmaReceiptReport {
    metrics: RmaReceiptMetrics;
    detail: { items: ClassifiedRma[]; total: number };
}

export interface RmaDetailOptions {
    category?: C;
    page: number;
    limit: number;
}

export function classifyRmaCycles(rows: readonly RmaCycleRow[], now: Date): ClassifiedRma[] {
    return rows.map((row) => {
        const category = classifyRmaCycle({ pickupStatus: row.pickupStatus, approvedAt: row.approvedAt, receivedAt: row.receivedAt, cancelledAt: row.cancelledAt, crmCaseId: row.crmCaseId });
        const days = category === C.RECEIVED && row.approvedAt && row.receivedAt ? daysBetween(row.approvedAt, row.receivedAt)
            : category === C.OPEN || category === C.FAILED || category === C.CANCELLED ? unresolvedAgeDays(row, category, now)
                : null;
        return { ...row, category, days };
    });
}

/** One pass over the rows: the median, the unresolved summaries and the page of the detail come from the same classification. The `category` filter only narrows the detail. */
export function buildRmaReceiptReport(rows: readonly RmaCycleRow[], now: Date, options: RmaDetailOptions): RmaReceiptReport {
    const classified = classifyRmaCycles(rows, now);
    const samples: RmaCaseSample[] = classified.map((row) => ({ category: row.category, days: row.days, hasCrmCase: row.crmCaseId !== null }));

    const listed = classified
        .filter((row) => options.category === undefined || row.category === options.category)
        .sort((a, b) => DETAIL_ORDER.indexOf(a.category) - DETAIL_ORDER.indexOf(b.category)
            || (b.days ?? -1) - (a.days ?? -1) || a.rmaId.localeCompare(b.rmaId));
    const start = (options.page - 1) * options.limit;
    return { metrics: buildRmaReceiptMetrics(samples), detail: { items: listed.slice(start, start + options.limit), total: listed.length } };
}
