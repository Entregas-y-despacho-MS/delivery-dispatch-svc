import { round1 } from '../../sla-report/domain/sla-metrics.js';

/** Longest range of the two reports, in days (the same as the other management reports). */
export const MAX_RANGE_DAYS = 366;

export enum ReportShift {
    MORNING   = 'morning',
    AFTERNOON = 'afternoon',
}

export enum ReportGranularity {
    DAY  = 'day',
    WEEK = 'week',
}

/** Who confirmed what happened. Only `driver_controllable` counts against the driver; `unattributed` takes a confirmation back. */
export enum DelayCause {
    DRIVER_CONTROLLABLE = 'driver_controllable',
    IMPOSSIBLE_ROUTE    = 'impossible_route',
    VEHICLE_FAILURE     = 'vehicle_failure',
    CUSTOMER_CHANGE     = 'customer_change',
    FORCE_MAJEURE       = 'force_majeure',
    OTHER_EXTERNAL      = 'other_external',
    UNATTRIBUTED        = 'unattributed',
}

export const FLEET_RULE_VERSION = 'fleet-failures-v1';
export const DELAY_RULE_VERSION = 'driver-delay-v1';

/** Failures per 100 vehicle-days, one decimal. It can pass 100. Without exposure there is no rate: `null` is N/D, never 0. */
export function ratePerHundred(failures: number, vehicleDays: number): number | null {
    return vehicleDays === 0 ? null : round1((failures / vehicleDays) * 100);
}

/** Whether `from`..`to` (YYYY-MM-DD, both included) is a range the reports accept. */
export function isValidRange(from: string, to: string): boolean {
    const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 + 1;
    return days >= 1 && days <= MAX_RANGE_DAYS;
}
