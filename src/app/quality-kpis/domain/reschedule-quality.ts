import { rateKpi, type QualityKpi } from './kpi.js';

export const RESCHEDULE_KPI_DATE_BASIS = 'promise_window_end';

/** One row of `dispatch_reschedules` of a dispatch in the cohort. `windowChanged` is false for a route reassignment. */
export interface RescheduleRow {
    dispatchId: number;
    windowChanged: boolean;
}

export interface RescheduleQuality {
    /** Unique dispatches rescheduled at least once (the numerator). */
    rescheduledDispatchCount: number;
    /** Reschedule events with a window change, shown apart: they never raise the denominator. */
    rescheduleEventCount: number;
    /** Rows that only moved the route: not a reschedule. */
    reassignmentOnlyCount: number;
}

export function summarizeReschedules(rows: RescheduleRow[]): RescheduleQuality {
    const dispatches = new Set<number>();
    let events = 0;
    let reassignments = 0;
    for (const row of rows) {
        if (!row.windowChanged) {
            reassignments += 1;
            continue;
        }
        events += 1;
        dispatches.add(row.dispatchId);
    }
    return { rescheduledDispatchCount: dispatches.size, rescheduleEventCount: events, reassignmentOnlyCount: reassignments };
}

/** Rescheduled unique dispatches over the unique eligible dispatches of the cohort. */
export function rescheduleRateKpi(quality: RescheduleQuality, eligibleDispatchCount: number): QualityKpi {
    return rateKpi({
        code: 'reschedule_rate',
        formula: 'unique eligible dispatches rescheduled / unique eligible dispatches of the cohort × 100',
        dateBasis: RESCHEDULE_KPI_DATE_BASIS,
        numerator: quality.rescheduledDispatchCount,
        denominator: eligibleDispatchCount,
    });
}
