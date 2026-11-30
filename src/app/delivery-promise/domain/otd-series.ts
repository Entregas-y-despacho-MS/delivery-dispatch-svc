import { toLocalMoment } from '../../scheduler/domain/task-schedule.js';
import { OtdNdReason, promiseRate, type PromiseOtdCounts, type PromiseShift } from './promise-otd-rule.js';

/** Size of the periods of the trend. A week starts on Monday (as `date_trunc('week')` does) and is named by that day. */
export enum OtdGranularity {
    DAY  = 'day',
    WEEK = 'week',
}

/** What the breakdown splits the cohort by. */
export enum OtdDimension {
    DATE          = 'date',
    ZONE          = 'zone',
    SHIFT         = 'shift',
    SERVICE_LEVEL = 'serviceLevel',
}

/** The counts of one group of the cohort (a period, a zone, a shift, a service level). The deliveries with no history are only counted for the whole range. */
export interface GroupCounts {
    onTime: number;
    late: number;
    openOverdue: number;
    closedUndelivered: number;
    excludedByCancellation: number;
}

export function emptyGroupCounts(): GroupCounts {
    return { onTime: 0, late: 0, openOverdue: 0, closedUndelivered: 0, excludedByCancellation: 0 };
}

export interface GroupRate {
    onTime: number;
    late: number;
    openOverdue: number;
    closedUndelivered: number;
    excludedCancellations: number;
    denominator: number;
    percentage: number | null;
    nd: OtdNdReason | null;
}

/**
 * The rate of one group. `unmeasurable` is the count of the WHOLE range: if some deliveries of the range have no promise
 * history, no group can claim a complete cohort, so every rate is N/D (same cause) and the figures are still shown.
 */
export function groupRate(counts: GroupCounts, unmeasurable: number): GroupRate {
    const rate = promiseRate(asPromiseCounts(counts, unmeasurable));
    return {
        onTime: counts.onTime,
        late: counts.late,
        openOverdue: counts.openOverdue,
        closedUndelivered: counts.closedUndelivered,
        excludedCancellations: counts.excludedByCancellation,
        denominator: rate.denominator,
        percentage: rate.percentage,
        nd: rate.nd,
    };
}

export function sumGroups(groups: readonly GroupCounts[]): GroupCounts {
    return groups.reduce(
        (total, g) => ({
            onTime: total.onTime + g.onTime,
            late: total.late + g.late,
            openOverdue: total.openOverdue + g.openOverdue,
            closedUndelivered: total.closedUndelivered + g.closedUndelivered,
            excludedByCancellation: total.excludedByCancellation + g.excludedByCancellation,
        }),
        emptyGroupCounts(),
    );
}

/** The whole range as the counts the rate is built from. */
export function asPromiseCounts(counts: GroupCounts, unmeasurable: number): PromiseOtdCounts {
    return { ...counts, replacedAfterExpiry: 0, reconstructed: 0, unmeasurable };
}

const MS_PER_DAY = 86_400_000;

function addDays(date: string, days: number): string {
    return new Date(Date.parse(`${date}T00:00:00Z`) + days * MS_PER_DAY).toISOString().slice(0, 10);
}

/** The Monday of the week of a `YYYY-MM-DD` day. */
export function mondayOf(date: string): string {
    const weekday = (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7;
    return addDays(date, -weekday);
}

/**
 * Every period from `from` to `to`, so a day with nothing to measure shows as an N/D point instead of a gap in the line.
 * A period that starts after today (Bolivia) is left out: its promises have not expired.
 */
export function periodStarts(from: string, to: string, granularity: OtdGranularity, now: Date): string[] {
    const today = toLocalMoment(now).date;
    const last = to < today ? to : today;
    const step = granularity === OtdGranularity.WEEK ? 7 : 1;
    const periods: string[] = [];
    for (let start = granularity === OtdGranularity.WEEK ? mondayOf(from) : from; start <= last; start = addDays(start, step)) periods.push(start);
    return periods;
}

/** Shows morning before afternoon, and the promises with no window last. */
export const SHIFT_ORDER: readonly PromiseShift[] = ['morning', 'afternoon', 'unknown'];

/**
 * The outcome a case list can be filtered by: the four classes of the cohort and, apart, the deliveries a cancellation
 * left out of it (so the cancellations can be documented: who asked, when). The default list is the cohort only.
 */
export enum OtdCaseOutcome {
    ON_TIME                = 'on_time',
    LATE                   = 'late',
    OPEN_OVERDUE           = 'open_overdue',
    CLOSED_UNDELIVERED     = 'closed_undelivered',
    EXCLUDED_BY_CANCELLATION = 'excluded_by_cancellation',
}

/** What the classified cohort calls the deliveries a cancellation left out. */
export const EXCLUDED_SQL_OUTCOME = 'excluded';

export const toSqlOutcome = (outcome: OtdCaseOutcome): string => (outcome === OtdCaseOutcome.EXCLUDED_BY_CANCELLATION ? EXCLUDED_SQL_OUTCOME : outcome);
export const fromSqlOutcome = (outcome: string): OtdCaseOutcome => (outcome === EXCLUDED_SQL_OUTCOME ? OtdCaseOutcome.EXCLUDED_BY_CANCELLATION : (outcome as OtdCaseOutcome));
