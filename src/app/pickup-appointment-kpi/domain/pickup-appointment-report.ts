import type { PickupAppointmentRow } from '../repositories/pickup-appointment-kpi.repository.js';
import {
    buildPickupAppointmentMetrics,
    classifyPickupAppointment,
    emptyAppointmentCounts,
    PickupAppointmentCategory as C,
    type PickupAppointmentCounts,
    type PickupAppointmentMetrics,
} from './appointment-cohort.js';

const MINUTE_MS = 60_000;

/** The order of the detail: what needs action first, then what was met, then what is out of the rate. */
const DETAIL_ORDER: readonly C[] = [C.FAILED, C.PENDING_OVERDUE, C.CANCELLED_AFTER_EXPIRY, C.LATE, C.UNKNOWN_TIMING, C.ON_TIME, C.CANCELLED_BEFORE_EXPIRY, C.NOT_DUE];

export interface ClassifiedAppointment extends PickupAppointmentRow {
    category: C;
    /** Minutes after the end of the window: until the collection for a late one, until the cut for one that is still overdue; null otherwise. */
    delayMinutes: number | null;
}

export interface PickupAppointmentReport {
    metrics: PickupAppointmentMetrics;
    counts: PickupAppointmentCounts;
    detail: { items: ClassifiedAppointment[]; total: number };
}

export interface PickupAppointmentDetailOptions {
    category?: C;
    page: number;
    limit: number;
}

function delayOf(row: PickupAppointmentRow, category: C, now: Date): number | null {
    const end = row.windowEnd.getTime();
    if (category === C.LATE && row.pickedUpAt) return Math.round((row.pickedUpAt.getTime() - end) / MINUTE_MS);
    if (category === C.FAILED || category === C.PENDING_OVERDUE || category === C.CANCELLED_AFTER_EXPIRY) return Math.max(0, Math.round((now.getTime() - end) / MINUTE_MS));
    return null;
}

export function classifyAppointments(rows: readonly PickupAppointmentRow[], now: Date): ClassifiedAppointment[] {
    return rows.map((row) => {
        const category = classifyPickupAppointment(
            { status: row.status, windowEnd: row.windowEnd, pickedUpAt: row.pickedUpAt, excludedByCancellation: row.excludedByCancellation, cancelledAt: row.cancelledAt },
            now,
        );
        return { ...row, category, delayMinutes: delayOf(row, category, now) };
    });
}

/**
 * One pass over the rows: the counts, the rate and the page of the detail all come from the same classification, so they cannot disagree.
 * The `category` filter only narrows the detail, never the rate.
 */
export function buildPickupAppointmentReport(rows: readonly PickupAppointmentRow[], now: Date, options: PickupAppointmentDetailOptions): PickupAppointmentReport {
    const classified = classifyAppointments(rows, now);
    const counts = emptyAppointmentCounts();
    for (const row of classified) counts[row.category] += 1;

    const listed = classified
        .filter((row) => options.category === undefined || row.category === options.category)
        .sort((a, b) => DETAIL_ORDER.indexOf(a.category) - DETAIL_ORDER.indexOf(b.category)
            || a.windowEnd.getTime() - b.windowEnd.getTime() || a.dispatchId - b.dispatchId);
    const start = (options.page - 1) * options.limit;
    return {
        metrics: buildPickupAppointmentMetrics(counts),
        counts,
        detail: { items: listed.slice(start, start + options.limit), total: listed.length },
    };
}
