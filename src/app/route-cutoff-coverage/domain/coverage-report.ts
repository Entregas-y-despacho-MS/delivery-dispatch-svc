/** The calculation of the coverage over frozen cutoffs. Pure. */
import { addDays, isOperatingDay, type OperatingCalendar } from '../../planning/domain/operating-calendar.js';

export const COVERAGE_KPI_CODE = 'route_cutoff_coverage';
export const COVERAGE_CALCULATION_VERSION = 'route-cutoff-coverage-v1';
export const MAX_RANGE_DAYS = 366;

/** `null` is N/D (nothing had to be covered), never 0. Two decimals, like the coverage of the planning runs. */
export function coveragePct(covered: number, eligible: number): number | null {
    return eligible === 0 ? null : Math.round((covered / eligible) * 10000) / 100;
}

export function isValidRange(from: string, to: string): boolean {
    const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 + 1;
    return days >= 1 && days <= MAX_RANGE_DAYS;
}

/**
 * The days of the trend: every day with a cutoff, plus every operating day up to `lastDay` that should have had one. With no
 * calendar only the days with a cutoff are known.
 */
export function trendDays(from: string, to: string, lastDay: string, calendar: OperatingCalendar | null, withCutoff: ReadonlySet<string>): string[] {
    const days: string[] = [];
    for (let day = from; day <= to; day = addDays(day, 1)) {
        if (withCutoff.has(day) || (calendar !== null && day <= lastDay && isOperatingDay(day, calendar))) days.push(day);
    }
    return days;
}
