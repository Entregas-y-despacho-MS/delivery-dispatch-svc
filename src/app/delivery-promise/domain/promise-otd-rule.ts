import { DispatchStatusEnum } from '../../../shared/enums/dispatch-status.enum.js';
import { isTerminalDispatchStatus } from '../../../modules/dispatch/dispatches/utils/terminal-statuses.js';
import { toLocalMoment } from '../../scheduler/domain/task-schedule.js';
import { percentage } from './percentage.js';

/**
 * Version of the rule that turns the promise history into the OTD (ST-383.2, ES-383). It travels with every answer, so a
 * figure stored or compared later says which rule produced it. Change it whenever the cohort, the classification or the
 * N/D conditions change.
 */
export const PROMISE_OTD_RULE_VERSION = 'otd-promise-v1';

/**
 * What became of a promise that already expired. The four values never overlap: each delivery is exactly one of them.
 * - `on_time`: delivered inside the promised window (both ends included). The only one in the numerator.
 * - `late`: delivered, but outside the window.
 * - `open_overdue`: not finished yet (active, or waiting for a new window). It stays in the denominator and counts as a miss.
 * - `closed_undelivered`: finished without a delivery (failed, returned, or cancelled after the promise expired).
 */
export enum PromiseOutcome {
    ON_TIME            = 'on_time',
    LATE               = 'late',
    OPEN_OVERDUE       = 'open_overdue',
    CLOSED_UNDELIVERED = 'closed_undelivered',
}

export interface MeasuredPromise {
    status: string;
    closedAt: Date | null;
    windowStart: Date;
    windowEnd: Date;
}

/**
 * Classifies one delivery whose measured promise expired and that was not left out by a cancellation. A delivered one
 * without a closing time cannot prove it arrived inside the window, so it is `late`, never silently on time.
 */
export function classifyPromiseOutcome(promise: MeasuredPromise): PromiseOutcome {
    if (promise.status === DispatchStatusEnum.DELIVERED) {
        const closed = promise.closedAt?.getTime();
        const inside = closed !== undefined && closed >= promise.windowStart.getTime() && closed <= promise.windowEnd.getTime();
        return inside ? PromiseOutcome.ON_TIME : PromiseOutcome.LATE;
    }
    return isTerminalDispatchStatus(promise.status) ? PromiseOutcome.CLOSED_UNDELIVERED : PromiseOutcome.OPEN_OVERDUE;
}

export type PromiseShift = 'morning' | 'afternoon' | 'unknown';

/** A promise that starts before 12:00 local time is the morning shift, as the rescheduling derives it (D-33). No window, no shift. */
const NOON_MINUTE = 12 * 60;

export function promiseShift(windowStart: Date | null): PromiseShift {
    if (!windowStart) return 'unknown';
    return toLocalMoment(windowStart).minuteOfDay < NOON_MINUTE ? 'morning' : 'afternoon';
}

/** Why the rate is N/D (never a 0 and never an invented figure). */
export enum OtdNdReason {
    /** No delivery whose promise expired in the range is left to measure. */
    NO_VALID_COHORT             = 'no_valid_cohort',
    /** Some deliveries of the range have no promise history, so the rate would be computed over an incomplete cohort. */
    HISTORY_COVERAGE_INCOMPLETE = 'history_coverage_incomplete',
}

/** What PostgreSQL returns for the cohort: only counts; the rate is built here. */
export interface PromiseOtdCounts {
    onTime: number;
    late: number;
    openOverdue: number;
    closedUndelivered: number;
    /** Cancelled on or before the end of their measured promise: out of the cohort. */
    excludedByCancellation: number;
    /** In the cohort and measured against an expired promise that a later change tried to replace. */
    replacedAfterExpiry: number;
    /** In the cohort and measured from a history rebuilt from older logs (not written at the time). */
    reconstructed: number;
    /** Notified deliveries of the range with no promise history: they cannot be measured. */
    unmeasurable: number;
}

export function emptyPromiseOtdCounts(): PromiseOtdCounts {
    return { onTime: 0, late: 0, openOverdue: 0, closedUndelivered: 0, excludedByCancellation: 0, replacedAfterExpiry: 0, reconstructed: 0, unmeasurable: 0 };
}

export function promiseDenominator(counts: PromiseOtdCounts): number {
    return counts.onTime + counts.late + counts.openOverdue + counts.closedUndelivered;
}

/** The reason the rate is N/D, or `null` when it can be shown. Missing history wins over an empty cohort: it is the real cause. */
export function resolveNd(counts: PromiseOtdCounts): OtdNdReason | null {
    if (counts.unmeasurable > 0) return OtdNdReason.HISTORY_COVERAGE_INCOMPLETE;
    return promiseDenominator(counts) === 0 ? OtdNdReason.NO_VALID_COHORT : null;
}

export interface PromiseRate {
    numerator: number;
    denominator: number;
    percentage: number | null;
    nd: OtdNdReason | null;
}

/** numerator / denominator with one decimal; `percentage` is null whenever the rate is N/D. */
export function promiseRate(counts: PromiseOtdCounts): PromiseRate {
    const denominator = promiseDenominator(counts);
    const nd = resolveNd(counts);
    return { numerator: counts.onTime, denominator, percentage: nd ? null : percentage(counts.onTime, denominator), nd };
}
