import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { OtdCaseOutcome, fromSqlOutcome, toSqlOutcome } from '../domain/otd-series.js';
import { filterParams, type DeliveryPromiseFilters } from './delivery-promise.sql.js';
import { MEASURED_COHORT_CTE } from './otd.repository.js';

/** One case as PostgreSQL returns it. Dates are `Date`s (the driver parses `timestamptz`). */
export interface OtdCaseRow {
    dispatchId: number;
    trackingCode: string | null;
    outcome: OtdCaseOutcome;
    status: string;
    shift: string;
    closedAt: Date | null;
    minutesOverdue: number | null;
    zoneId: number | null;
    zoneName: string | null;
    serviceLevelId: number | null;
    serviceLevelName: string | null;
    windowStart: Date;
    windowEnd: Date;
    source: string;
    requestedBy: string | null;
    promiseCount: number;
    replacedAfterExpiry: boolean;
    reconstructed: boolean;
    cancelledAt: Date | null;
    cancellationSource: string | null;
    cancellationRequestedBy: string | null;
}

interface RawCaseRow {
    dispatch_id: number;
    tracking_code: string | null;
    outcome: string;
    status: string;
    shift: string;
    closed_at: Date | null;
    minutes_overdue: number | null;
    zone_id: number | null;
    zone_name: string | null;
    service_level_id: number | null;
    service_level_name: string | null;
    window_start: Date;
    window_end: Date;
    source: string;
    requested_by: string | null;
    promise_count: number;
    replaced_after_expiry: boolean;
    reconstructed: boolean;
    cancelled_at: Date | null;
    cancellation_source: string | null;
    cancellation_requested_by: string | null;
}

/**
 * `$7` is the outcome filter (NULL = the cohort of the OTD, i.e. everything but the cancellations left out of it). The
 * cases are the very rows the report counts, ordered by the end of the promise, oldest first, then by dispatch.
 */
const CASES_WHERE_SQL = `WHERE ($7::text IS NULL AND c.outcome <> 'excluded') OR ($7::text IS NOT NULL AND c.outcome = $7::text)`;

export const CASES_COUNT_SQL = `
    WITH ${MEASURED_COHORT_CTE}
    SELECT COUNT(*)::int AS total
      FROM classified c
     ${CASES_WHERE_SQL}`;

/** `$8` is the page size and `$9` the offset. Minutes are whole minutes, rounded down; only an overdue or late case has them. */
export const CASES_PAGE_SQL = `
    WITH ${MEASURED_COHORT_CTE}
    SELECT c.dispatch_id, d.tracking_code, c.outcome, c.status, c.shift, c.closed_at,
           CASE
               WHEN c.outcome = 'open_overdue' THEN FLOOR(EXTRACT(EPOCH FROM ($6::timestamptz - c.window_end)) / 60)::int
               WHEN c.outcome = 'late' AND c.closed_at > c.window_end THEN FLOOR(EXTRACT(EPOCH FROM (c.closed_at - c.window_end)) / 60)::int
           END AS minutes_overdue,
           c.zone_id, z.name AS zone_name, c.service_level_id, sl.name AS service_level_name,
           c.window_start, c.window_end, c.source, c.requested_by, c.promise_count, c.replaced_after_expiry, c.reconstructed,
           c.cancelled_at, c.cancellation_source, c.cancellation_requested_by
      FROM classified c
      JOIN dispatches d ON d.dispatch_id = c.dispatch_id
      LEFT JOIN delivery_zones z ON z.delivery_zone_id = c.zone_id
      LEFT JOIN service_levels sl ON sl.service_level_id = c.service_level_id
     ${CASES_WHERE_SQL}
     ORDER BY c.window_end ASC, c.dispatch_id ASC
     LIMIT $8::int OFFSET $9::int`;

/** The cases behind the OTD, one page at a time: the app receives only the page, never the whole cohort. */
@Injectable()
export class OtdCasesRepository {
    constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

    async count(filters: DeliveryPromiseFilters, now: Date, outcome: OtdCaseOutcome | null): Promise<number> {
        const rows: { total: number }[] = await this.dataSource.query(CASES_COUNT_SQL, [...filterParams(filters, now), outcome ? toSqlOutcome(outcome) : null]);
        return rows[0]?.total ?? 0;
    }

    async page(filters: DeliveryPromiseFilters, now: Date, outcome: OtdCaseOutcome | null, limit: number, offset: number): Promise<OtdCaseRow[]> {
        const rows: RawCaseRow[] = await this.dataSource.query(CASES_PAGE_SQL, [...filterParams(filters, now), outcome ? toSqlOutcome(outcome) : null, limit, offset]);
        return rows.map((row) => ({
            dispatchId: row.dispatch_id,
            trackingCode: row.tracking_code,
            outcome: fromSqlOutcome(row.outcome),
            status: row.status,
            shift: row.shift,
            closedAt: row.closed_at,
            minutesOverdue: row.minutes_overdue,
            zoneId: row.zone_id,
            zoneName: row.zone_name,
            serviceLevelId: row.service_level_id,
            serviceLevelName: row.service_level_name,
            windowStart: row.window_start,
            windowEnd: row.window_end,
            source: row.source,
            requestedBy: row.requested_by,
            promiseCount: row.promise_count,
            replacedAfterExpiry: row.replaced_after_expiry,
            reconstructed: row.reconstructed,
            cancelledAt: row.cancelled_at,
            cancellationSource: row.cancellation_source,
            cancellationRequestedBy: row.cancellation_requested_by,
        }));
    }
}
