import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, type EntityManager } from 'typeorm';
import { OPERATING_TIME_ZONE } from '../../../modules/dispatch/dispatches/utils/operating-date.util.js';
import { FROM_TS, TO_TS } from '../../delivery-promise/repositories/delivery-promise.sql.js';
import type { DelayCause, ReportGranularity } from '../domain/fleet-exposure.js';

export interface DelayFilters {
    from: string;
    to: string;
    zoneId?: number;
    vehicleType?: string;
    shift?: string;
}

/**
 * The opportunities of the delay indicator (ST-386.2): a delivery whose MEASURED promise (ST-383.1) expired, not left out by a
 * cancellation, that a driver could execute. The driver is the one who held it when the promise expired: of the manifests written
 * up to that instant, the last one of each route, keeping the routes that still listed the stop (not held back), the newest. And
 * that driver had accepted that route by then, with the stop not failing the load check. One row per delivery.
 *
 * A delivery marked as delivered with no closing time cannot be judged: it is not an opportunity and is counted apart.
 *
 * `late`: not delivered by the end of the promise (delivering before the window opens is not a delay). `cause`: the last
 * confirmation made for that promise, or `unattributed`; `NULL` when it was not late. `shift` is morning when the promise starts
 * before 12:00 in Bolivia.
 * Parameters: `$1` from, `$2` to (Bolivia days), `$3` zone id, `$4` vehicle type, `$5` shift, `$6` the moment of the query, `$7`
 * one dispatch (then the dates do not apply). `$1`-`$5` and `$7` may be NULL.
 */
const OPPORTUNITIES_CTE = `
    expired AS (
        SELECT mp.dispatch_id, mp.dispatch_promise_event_id, mp.window_start, mp.window_end, d.delivery_zone_id AS zone_id,
               s.name AS status, d.closed_at, d.tracking_code,
               CASE WHEN EXTRACT(HOUR FROM mp.window_start AT TIME ZONE '${OPERATING_TIME_ZONE}') < 12 THEN 'morning' ELSE 'afternoon' END AS shift
          FROM dispatch_measured_promises mp
          JOIN dispatches d ON d.dispatch_id = mp.dispatch_id
          JOIN dispatch_types t ON t.dispatch_type_id = d.dispatch_type_id AND t.name = 'delivery'
          JOIN dispatch_statuses s ON s.dispatch_status_id = d.dispatch_status_id
         WHERE NOT mp.excluded_by_cancellation
           AND mp.window_end < $6::timestamptz
           AND ($7::int IS NOT NULL OR (mp.window_end >= ${FROM_TS} AND mp.window_end < ${TO_TS}))
           AND ($7::int IS NULL OR mp.dispatch_id = $7::int)
           AND ($3::int IS NULL OR d.delivery_zone_id = $3::int)
    ), assigned AS (
        SELECT x.*, held.route_batch_id, held.driver_id, held.vehicle_id
          FROM expired x
          LEFT JOIN LATERAL (
                SELECT latest.route_batch_id, latest.driver_id, latest.vehicle_id
                  FROM (
                        SELECT DISTINCT ON (m.route_batch_id) m.route_manifest_id, m.route_batch_id, m.driver_id, m.vehicle_id, m.created_at
                          FROM route_manifests m
                         WHERE m.created_at <= x.window_end
                           AND m.route_batch_id IN (
                                SELECT other.route_batch_id FROM route_manifest_stops os
                                  JOIN route_manifests other ON other.route_manifest_id = os.route_manifest_id
                                 WHERE os.dispatch_id = x.dispatch_id)
                         ORDER BY m.route_batch_id, m.manifest_version DESC
                       ) AS latest
                  JOIN route_manifest_stops st ON st.route_manifest_id = latest.route_manifest_id
                       AND st.dispatch_id = x.dispatch_id AND st.stop_state <> 'excluded'
                 ORDER BY latest.created_at DESC, latest.route_manifest_id DESC
                 LIMIT 1
          ) AS held ON TRUE
    ), executable AS (
        SELECT a.*, v.type AS vehicle_type,
               a.driver_id IS NOT NULL
               AND EXISTS (SELECT 1 FROM route_batch_events r
                            WHERE r.route_batch_id = a.route_batch_id AND r.event_type = 'batch_accepted'
                              AND r.actor_user_id = a.driver_id AND r.created_at <= a.window_end)
               AND COALESCE((SELECT e.event_type FROM dispatch_events e
                              WHERE e.dispatch_id = a.dispatch_id AND e.event_type IN ('cotejo_failed', 'cotejo_resolved')
                                AND e.metadata->>'routeBatchId' = a.route_batch_id::text AND e.created_at <= a.window_end
                              ORDER BY e.created_at DESC, e.dispatch_event_id DESC LIMIT 1), '') <> 'cotejo_failed' AS was_executable
          FROM assigned a
          LEFT JOIN vehicles v ON v.vehicle_id = a.vehicle_id
         WHERE ($4::text IS NULL OR v.type = $4::text)
           AND ($5::text IS NULL OR a.shift = $5::text)
    ), judged AS (
        SELECT x.*, x.status = 'delivered' AND x.closed_at IS NULL AS undated,
               NOT (x.status = 'delivered' AND x.closed_at IS NOT NULL AND x.closed_at <= x.window_end) AS late
          FROM executable x
    ), opportunities AS (
        SELECT j.*,
               CASE WHEN j.late THEN COALESCE(c.cause, 'unattributed') END AS cause,
               c.reason AS cause_reason, c.confirmed_by_user_id, c.confirmed_at
          FROM judged j
          LEFT JOIN LATERAL (
                SELECT cause, reason, confirmed_by_user_id, confirmed_at FROM dispatch_delay_causes dc
                 WHERE dc.dispatch_id = j.dispatch_id AND dc.dispatch_promise_event_id = j.dispatch_promise_event_id
                   AND dc.driver_id = j.driver_id
                 ORDER BY dc.dispatch_delay_cause_id DESC LIMIT 1
          ) c ON j.late
         WHERE j.was_executable AND NOT j.undated
    )`;

const COUNTS = `
    COUNT(*)::int AS opportunities,
    COUNT(*) FILTER (WHERE late)::int AS late,
    COUNT(*) FILTER (WHERE cause = 'driver_controllable')::int AS attributable,
    COUNT(*) FILTER (WHERE cause = 'unattributed')::int AS unattributed`;

/** `from` and `to` are NULL only when one dispatch is asked for. */
type QueryFilters = Omit<DelayFilters, 'from' | 'to'> & { from: string | null; to: string | null };

const params = (f: QueryFilters, now: Date, dispatchId: number | null = null) =>
    [f.from, f.to, f.zoneId ?? null, f.vehicleType ?? null, f.shift ?? null, now, dispatchId];

export interface DelayCounts {
    opportunities: number;
    late: number;
    attributable: number;
    unattributed: number;
}

export interface DelayTotals extends DelayCounts {
    byCause: Record<string, number>;
    notExecutable: number;
    withoutClosingTime: number;
}

export interface DelayDriverRow extends DelayCounts {
    driverId: number;
    driverName: string;
}

export interface DelayPeriodRow extends DelayCounts {
    period: string;
}

export interface DelayCaseRow {
    dispatchId: number;
    trackingCode: string | null;
    driverId: number;
    driverName: string;
    routeBatchId: number;
    zoneId: number | null;
    shift: string;
    windowStart: Date;
    windowEnd: Date;
    status: string;
    closedAt: Date | null;
    cause: DelayCause;
    causeReason: string | null;
    confirmedByUserId: number | null;
    confirmedAt: Date | null;
}

export interface DelayCauseHistoryRow {
    cause: DelayCause;
    reason: string;
    driverId: number;
    confirmedByUserId: number;
    confirmedAt: Date;
}

export interface LateOpportunity {
    dispatchPromiseEventId: number;
    driverId: number;
}

@Injectable()
export class DriverDelaysRepository {
    constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

    /** The totals, with the late ones by cause and the expired deliveries left out: not executable, or with no closing time. */
    async totals(filters: DelayFilters, now: Date): Promise<DelayTotals> {
        const [row]: (Omit<DelayTotals, 'byCause'> & { byCause: Record<string, number> | null })[] = await this.dataSource.query(
            `WITH ${OPPORTUNITIES_CTE}
             SELECT ${COUNTS},
                    (SELECT jsonb_object_agg(cause, total) FROM (SELECT cause, COUNT(*)::int AS total FROM opportunities WHERE late GROUP BY cause) g) AS "byCause",
                    (SELECT COUNT(*)::int FROM judged WHERE NOT was_executable) AS "notExecutable",
                    (SELECT COUNT(*)::int FROM judged WHERE was_executable AND undated) AS "withoutClosingTime"
               FROM opportunities`,
            params(filters, now),
        );
        return { ...row!, byCause: row!.byCause ?? {} };
    }

    async trend(filters: DelayFilters, now: Date, granularity: ReportGranularity): Promise<DelayPeriodRow[]> {
        return await this.dataSource.query(
            `WITH ${OPPORTUNITIES_CTE}
             SELECT to_char(date_trunc($8::text, window_end AT TIME ZONE '${OPERATING_TIME_ZONE}'), 'YYYY-MM-DD') AS period, ${COUNTS}
               FROM opportunities GROUP BY 1 ORDER BY 1`,
            [...params(filters, now), granularity],
        );
    }

    async countDrivers(filters: DelayFilters, now: Date): Promise<number> {
        const [row]: { total: number }[] = await this.dataSource.query(
            `WITH ${OPPORTUNITIES_CTE} SELECT COUNT(DISTINCT driver_id)::int AS total FROM opportunities`,
            params(filters, now),
        );
        return row?.total ?? 0;
    }

    /** By name on purpose: the rate never orders the drivers. */
    async drivers(filters: DelayFilters, now: Date, limit: number, offset: number): Promise<DelayDriverRow[]> {
        return await this.dataSource.query(
            `WITH ${OPPORTUNITIES_CTE}
             SELECT o.driver_id AS "driverId", u.full_name AS "driverName", ${COUNTS}
               FROM opportunities o JOIN users u ON u.user_id = o.driver_id
              GROUP BY o.driver_id, u.full_name
              ORDER BY u.full_name, o.driver_id
              LIMIT $8::int OFFSET $9::int`,
            [...params(filters, now), limit, offset],
        );
    }

    async countCases(filters: DelayFilters, now: Date, driverId: number | null, cause: DelayCause | null): Promise<number> {
        const [row]: { total: number }[] = await this.dataSource.query(
            `WITH ${OPPORTUNITIES_CTE}
             SELECT COUNT(*)::int AS total FROM opportunities
              WHERE late AND ($8::int IS NULL OR driver_id = $8::int) AND ($9::text IS NULL OR cause = $9::text)`,
            [...params(filters, now), driverId, cause],
        );
        return row?.total ?? 0;
    }

    async cases(filters: DelayFilters, now: Date, driverId: number | null, cause: DelayCause | null, limit: number, offset: number): Promise<DelayCaseRow[]> {
        return await this.dataSource.query(
            `WITH ${OPPORTUNITIES_CTE}
             SELECT o.dispatch_id AS "dispatchId", o.tracking_code AS "trackingCode", o.driver_id AS "driverId", u.full_name AS "driverName",
                    o.route_batch_id AS "routeBatchId", o.zone_id AS "zoneId", o.shift, o.window_start AS "windowStart",
                    o.window_end AS "windowEnd", o.status, o.closed_at AS "closedAt", o.cause, o.cause_reason AS "causeReason",
                    o.confirmed_by_user_id AS "confirmedByUserId", o.confirmed_at AS "confirmedAt"
               FROM opportunities o JOIN users u ON u.user_id = o.driver_id
              WHERE o.late AND ($8::int IS NULL OR o.driver_id = $8::int) AND ($9::text IS NULL OR o.cause = $9::text)
              ORDER BY o.window_end, o.dispatch_id
              LIMIT $10::int OFFSET $11::int`,
            [...params(filters, now), driverId, cause, limit, offset],
        );
    }

    /** The late opportunity of one delivery, or `null`: a delivery that is not late, or that no driver could execute. */
    async lateOpportunity(manager: EntityManager, dispatchId: number, now: Date): Promise<LateOpportunity | null> {
        const [row]: (LateOpportunity | undefined)[] = await manager.query(
            `WITH ${OPPORTUNITIES_CTE}
             SELECT dispatch_promise_event_id AS "dispatchPromiseEventId", driver_id AS "driverId" FROM opportunities WHERE late`,
            params({ from: null, to: null }, now, dispatchId),
        );
        return row ?? null;
    }

    async history(dispatchId: number): Promise<DelayCauseHistoryRow[]> {
        return await this.dataSource.query(
            `SELECT cause, reason, driver_id AS "driverId", confirmed_by_user_id AS "confirmedByUserId", confirmed_at AS "confirmedAt"
               FROM dispatch_delay_causes WHERE dispatch_id = $1 ORDER BY dispatch_delay_cause_id`,
            [dispatchId],
        );
    }
}
