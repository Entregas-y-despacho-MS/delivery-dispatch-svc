import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { OPERATING_TIME_ZONE } from '../../../modules/dispatch/dispatches/utils/operating-date.util.js';
import { OtdDimension, OtdGranularity, type GroupCounts } from '../domain/otd-series.js';
import { filterParams, type DeliveryPromiseFilters } from './delivery-promise.sql.js';
import { MEASURED_COHORT_CTE, UNMEASURABLE_SQL } from './otd.repository.js';

/** One group of the cohort as PostgreSQL returns it: the counts per class and what identifies the group. */
export interface GroupRow extends GroupCounts {
    key: string | null;
    label: string | null;
}

interface RawGroupRow {
    group_key: string | null;
    group_label: string | null;
    on_time: number;
    late: number;
    open_overdue: number;
    closed_undelivered: number;
    excluded_by_cancellation: number;
}

const GROUP_COUNTS_SQL = `COUNT(*) FILTER (WHERE c.outcome = 'on_time')::int AS on_time,
           COUNT(*) FILTER (WHERE c.outcome = 'late')::int AS late,
           COUNT(*) FILTER (WHERE c.outcome = 'open_overdue')::int AS open_overdue,
           COUNT(*) FILTER (WHERE c.outcome = 'closed_undelivered')::int AS closed_undelivered,
           COUNT(*) FILTER (WHERE c.outcome = 'excluded')::int AS excluded_by_cancellation`;

/** The Bolivia day an expired promise is placed on, as `YYYY-MM-DD`; `unit` is a literal of `OtdGranularity`, never user text. */
const periodSql = (unit: OtdGranularity | 'day'): string => `to_char(date_trunc('${unit}', c.window_end AT TIME ZONE '${OPERATING_TIME_ZONE}'), 'YYYY-MM-DD')`;

/** Trend: the cohort of the OTD grouped by the period its promise expired in. Only the periods that have something are returned. */
export const TREND_SQL = (granularity: OtdGranularity): string => `
    WITH ${MEASURED_COHORT_CTE}
    SELECT ${periodSql(granularity)} AS group_key, ${periodSql(granularity)} AS group_label, ${GROUP_COUNTS_SQL}
      FROM classified c
     GROUP BY 1, 2
     ORDER BY 1`;

/** Each dimension of the breakdown: the key and name of the group and, when the name lives in a catalog, its join. All literals. */
const DIMENSIONS: Record<OtdDimension, { key: string; label: string; join: string; order: string }> = {
    [OtdDimension.DATE]:          { key: periodSql('day'), label: periodSql('day'), join: '', order: '1' },
    [OtdDimension.ZONE]:          { key: 'c.zone_id::text', label: 'z.name', join: 'LEFT JOIN delivery_zones z ON z.delivery_zone_id = c.zone_id', order: '2 NULLS LAST, 1' },
    [OtdDimension.SHIFT]:         { key: 'c.shift', label: 'c.shift', join: '', order: '1' },
    [OtdDimension.SERVICE_LEVEL]: { key: 'c.service_level_id::text', label: 'sl.name', join: 'LEFT JOIN service_levels sl ON sl.service_level_id = c.service_level_id', order: '2 NULLS LAST, 1' },
};

export const BREAKDOWN_SQL = (dimension: OtdDimension): string => {
    const { key, label, join, order } = DIMENSIONS[dimension];
    return `
    WITH ${MEASURED_COHORT_CTE}
    SELECT ${key} AS group_key, ${label} AS group_label, ${GROUP_COUNTS_SQL}
      FROM classified c
      ${join}
     GROUP BY 1, 2
     ORDER BY ${order}`;
};

/** Notified deliveries of the range with no promise history (same cut and filters as the cohort). */
export const UNMEASURABLE_COUNT_SQL = UNMEASURABLE_SQL;

/** The groups of the OTD cohort, computed by PostgreSQL: the app only receives the counts of each group, never the dispatches. */
@Injectable()
export class OtdSeriesRepository {
    constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

    async trend(filters: DeliveryPromiseFilters, now: Date, granularity: OtdGranularity): Promise<GroupRow[]> {
        return await this.groups(TREND_SQL(granularity), filters, now);
    }

    async breakdown(filters: DeliveryPromiseFilters, now: Date, dimension: OtdDimension): Promise<GroupRow[]> {
        return await this.groups(BREAKDOWN_SQL(dimension), filters, now);
    }

    async countUnmeasurable(filters: DeliveryPromiseFilters, now: Date): Promise<number> {
        const rows: { n: number }[] = await this.dataSource.query(UNMEASURABLE_COUNT_SQL, filterParams(filters, now));
        return rows[0]?.n ?? 0;
    }

    private async groups(sql: string, filters: DeliveryPromiseFilters, now: Date): Promise<GroupRow[]> {
        const rows: RawGroupRow[] = await this.dataSource.query(sql, filterParams(filters, now));
        return rows.map((row) => ({
            key: row.group_key,
            label: row.group_label,
            onTime: row.on_time,
            late: row.late,
            openOverdue: row.open_overdue,
            closedUndelivered: row.closed_undelivered,
            excludedByCancellation: row.excluded_by_cancellation,
        }));
    }
}
