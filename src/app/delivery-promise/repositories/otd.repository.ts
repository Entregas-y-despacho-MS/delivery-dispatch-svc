import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { DispatchStatusEnum } from '../../../shared/enums/dispatch-status.enum.js';
import { TERMINAL_DISPATCH_STATUSES } from '../../../modules/dispatch/dispatches/utils/terminal-statuses.js';
import { OPERATING_TIME_ZONE } from '../../../modules/dispatch/dispatches/utils/operating-date.util.js';
import type { OtdCounts } from '../domain/otd-metrics.js';
import type { PromiseOtdCounts } from '../domain/promise-otd-rule.js';
import { FILTERS_SQL, FROM_TS, TO_TS, VALID_WINDOW_SQL, filterParams, type DeliveryPromiseFilters } from './delivery-promise.sql.js';

/** Finished without a delivery: they had a promise to keep and did not keep it. */
const CLOSED_UNDELIVERED_STATUSES_SQL = TERMINAL_DISPATCH_STATUSES.filter((status) => status !== DispatchStatusEnum.DELIVERED)
    .map((status) => `'${status}'`)
    .join(', ');

/**
 * The cohort of the OTD (ST-383.2): one row per delivery whose MEASURED promise expired inside the range and before the
 * cut, classified once in `outcome`. The measured promise comes from the history of ST-383.1
 * (`dispatch_measured_promises`), not from the window the dispatch holds today, so a change made after the promise expired
 * does not hide the miss. Rules (see `delivery-dispatch-db/migrations/037`): a change up to the end of the promise in force
 * replaces it, a later one does not; a cancellation up to the end of the measured promise leaves the delivery out
 * (`excluded`), a later one does not.
 *
 * `outcome`: `excluded` | `on_time` (delivered inside the window, ends included) | `late` (delivered outside it, or with no
 * closing time) | `closed_undelivered` (finished without a delivery) | `open_overdue` (not finished). `shift` is `morning`
 * when the promise starts before 12:00 Bolivia time, else `afternoon` (the same rule as the rescheduling, D-33).
 * Parameters are the common ones of `delivery-promise.sql.ts`; the optional filters apply to the dispatch `d` and its status `s`.
 */
export const MEASURED_COHORT_CTE = `
    measured AS (
        SELECT d.dispatch_id, d.delivery_zone_id AS zone_id, d.service_level_id, s.name AS status, d.closed_at,
               mp.window_start, mp.window_end, mp.source, mp.requested_by, mp.promise_count, mp.replaced_after_expiry,
               mp.has_reconstructed_events AS reconstructed, mp.excluded_by_cancellation AS excluded,
               mp.cancelled_at, mp.cancellation_source, mp.cancellation_requested_by
          FROM dispatch_measured_promises mp
          JOIN dispatches d ON d.dispatch_id = mp.dispatch_id
          JOIN dispatch_types t ON t.dispatch_type_id = d.dispatch_type_id AND t.name = 'delivery'
          JOIN dispatch_statuses s ON s.dispatch_status_id = d.dispatch_status_id
         WHERE ${FILTERS_SQL}
           AND mp.window_end >= ${FROM_TS}
           AND mp.window_end < ${TO_TS}
           AND mp.window_end < $6::timestamptz
    ), classified AS (
        SELECT m.*,
               CASE
                   WHEN m.excluded THEN 'excluded'
                   WHEN m.status = '${DispatchStatusEnum.DELIVERED}' THEN
                       CASE WHEN m.closed_at BETWEEN m.window_start AND m.window_end THEN 'on_time' ELSE 'late' END
                   WHEN m.status IN (${CLOSED_UNDELIVERED_STATUSES_SQL}) THEN 'closed_undelivered'
                   ELSE 'open_overdue'
               END AS outcome,
               CASE WHEN EXTRACT(HOUR FROM m.window_start AT TIME ZONE '${OPERATING_TIME_ZONE}') < 12 THEN 'morning' ELSE 'afternoon' END AS shift
          FROM measured m
    )`;

/**
 * Notified deliveries of the range that have NO promise history (ST-383.1 could not rebuild them): they cannot be measured,
 * so the rate is N/D instead of being computed over an incomplete cohort. They are placed by the window they hold today,
 * the only date left for them.
 */
export const UNMEASURABLE_SQL = `
    SELECT COUNT(*)::int AS n
      FROM dispatches d
      JOIN dispatch_types t ON t.dispatch_type_id = d.dispatch_type_id AND t.name = 'delivery'
      JOIN dispatch_statuses s ON s.dispatch_status_id = d.dispatch_status_id
     WHERE ${FILTERS_SQL}
       AND d.promise_notified_at IS NOT NULL
       AND d.scheduled_window_end >= ${FROM_TS}
       AND d.scheduled_window_end < ${TO_TS}
       AND d.scheduled_window_end < $6::timestamptz
       AND NOT EXISTS (SELECT 1 FROM dispatch_promise_events e WHERE e.dispatch_id = d.dispatch_id)`;

/** The counts of the OTD by cohort of measured promise: one pass over the classified cohort plus the deliveries without history. */
export const PROMISE_COHORT_SQL = `
    WITH ${MEASURED_COHORT_CTE}
    SELECT COUNT(*) FILTER (WHERE c.outcome = 'on_time')::int AS on_time,
           COUNT(*) FILTER (WHERE c.outcome = 'late')::int AS late,
           COUNT(*) FILTER (WHERE c.outcome = 'open_overdue')::int AS open_overdue,
           COUNT(*) FILTER (WHERE c.outcome = 'closed_undelivered')::int AS closed_undelivered,
           COUNT(*) FILTER (WHERE c.outcome = 'excluded')::int AS excluded_by_cancellation,
           COUNT(*) FILTER (WHERE c.outcome <> 'excluded' AND c.replaced_after_expiry)::int AS replaced_after_expiry,
           COUNT(*) FILTER (WHERE c.outcome <> 'excluded' AND c.reconstructed)::int AS reconstructed,
           (${UNMEASURABLE_SQL.trim()}) AS unmeasurable
      FROM classified c`;

/**
 * The historic punctuality of the completed deliveries (`basis=deliveredAt`): the delivered dispatches closed inside the
 * range, measured against the window in force when they were delivered. It is the ES-54 rule (`/reports/sla`, left
 * untouched) with one difference: a delivery without a valid window is shown apart (`invalid`), not counted as late.
 * Cancellations are not completed deliveries: they are only counted, with their reason. `$6` caps the closing time at the cut.
 */
export const OTD_DELIVERED_AT_SQL = `
    SELECT COUNT(*) FILTER (WHERE s.name = '${DispatchStatusEnum.DELIVERED}' AND ${VALID_WINDOW_SQL})::int AS eligible,
           COUNT(*) FILTER (
               WHERE s.name = '${DispatchStatusEnum.DELIVERED}' AND ${VALID_WINDOW_SQL} AND d.closed_at BETWEEN d.scheduled_window_start AND d.scheduled_window_end
           )::int AS on_time,
           COUNT(*) FILTER (WHERE s.name = '${DispatchStatusEnum.DELIVERED}' AND NOT ${VALID_WINDOW_SQL})::int AS invalid_window,
           COUNT(*) FILTER (WHERE s.name = '${DispatchStatusEnum.CANCELLED}')::int AS excluded_cancellations,
           0::int AS unreconstructable_cancellations,
           COUNT(*) FILTER (
               WHERE s.name = '${DispatchStatusEnum.DELIVERED}' AND ${VALID_WINDOW_SQL}
                 AND EXISTS (SELECT 1 FROM dispatch_reschedules r WHERE r.dispatch_id = d.dispatch_id AND r.previous_window_end IS NOT NULL)
           )::int AS rescheduled_promise
      FROM dispatches d
      JOIN dispatch_types t ON t.dispatch_type_id = d.dispatch_type_id AND t.name = 'delivery'
      JOIN dispatch_statuses s ON s.dispatch_status_id = d.dispatch_status_id
     WHERE ${FILTERS_SQL}
       AND s.name IN ('${DispatchStatusEnum.DELIVERED}', '${DispatchStatusEnum.CANCELLED}')
       AND d.closed_at >= ${FROM_TS}
       AND d.closed_at < ${TO_TS}
       AND d.closed_at <= $6::timestamptz`;

interface DeliveredAtRow {
    eligible: number;
    on_time: number;
    invalid_window: number;
    excluded_cancellations: number;
    unreconstructable_cancellations: number;
    rescheduled_promise: number;
}

interface PromiseCohortRow {
    on_time: number;
    late: number;
    open_overdue: number;
    closed_undelivered: number;
    excluded_by_cancellation: number;
    replaced_after_expiry: number;
    reconstructed: number;
    unmeasurable: number;
}

/** The counts of the OTD, computed by PostgreSQL: the app only receives the counts, never the dispatches. */
@Injectable()
export class OtdRepository {
    constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

    /** `filters.from` and `filters.to` are Bolivia days (`YYYY-MM-DD`), both included; the caller has already validated the range. */
    async countPromiseCohort(filters: DeliveryPromiseFilters, now: Date): Promise<PromiseOtdCounts> {
        const rows: PromiseCohortRow[] = await this.dataSource.query(PROMISE_COHORT_SQL, filterParams(filters, now));
        const row = rows[0];
        return {
            onTime: row?.on_time ?? 0,
            late: row?.late ?? 0,
            openOverdue: row?.open_overdue ?? 0,
            closedUndelivered: row?.closed_undelivered ?? 0,
            excludedByCancellation: row?.excluded_by_cancellation ?? 0,
            replacedAfterExpiry: row?.replaced_after_expiry ?? 0,
            reconstructed: row?.reconstructed ?? 0,
            unmeasurable: row?.unmeasurable ?? 0,
        };
    }

    /** The counts of the historic punctuality by closing time (`basis=deliveredAt`), same shape and same filters. */
    async countDeliveredAt(filters: DeliveryPromiseFilters, now: Date): Promise<OtdCounts> {
        return await this.count(OTD_DELIVERED_AT_SQL, filters, now);
    }

    private async count(sql: string, filters: DeliveryPromiseFilters, now: Date): Promise<OtdCounts> {
        const rows: DeliveredAtRow[] = await this.dataSource.query(sql, filterParams(filters, now));
        const row = rows[0];
        return {
            eligible: row?.eligible ?? 0,
            onTime: row?.on_time ?? 0,
            invalidWindow: row?.invalid_window ?? 0,
            excludedCancellations: row?.excluded_cancellations ?? 0,
            unreconstructableCancellations: row?.unreconstructable_cancellations ?? 0,
            rescheduledPromise: row?.rescheduled_promise ?? 0,
        };
    }
}
