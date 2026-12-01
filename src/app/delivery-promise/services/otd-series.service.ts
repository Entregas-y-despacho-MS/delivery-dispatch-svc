import { Injectable } from '@nestjs/common';
import { OPERATING_TIME_ZONE } from '../../../modules/dispatch/dispatches/utils/operating-date.util.js';
import { assertSlaRange } from '../../sla-report/domain/sla-date-range.js';
import { OTD_DATE_BASIS, OtdBasis } from '../domain/otd-basis.js';
import { appliedFilters } from '../domain/otd-metrics.js';
import {
    OtdDimension,
    OtdGranularity,
    SHIFT_ORDER,
    emptyGroupCounts,
    groupRate,
    periodStarts,
    sumGroups,
    type GroupCounts,
    type GroupRate,
} from '../domain/otd-series.js';
import { PROMISE_OTD_RULE_VERSION } from '../domain/promise-otd-rule.js';
import type { OtdBreakdownReportDto, OtdBreakdownRowDto, OtdGroupRateDto, OtdTrendDto, OtdTrendPointDto } from '../dto/otd-series.dto.js';
import type { DeliveryPromiseFilters } from '../repositories/delivery-promise.sql.js';
import { OtdSeriesRepository, type GroupRow } from '../repositories/otd-series.repository.js';

function toDto(rate: GroupRate): OtdGroupRateDto {
    return { ...rate, nd: rate.nd ? { reason: rate.nd } : null };
}

/**
 * ST-383.2 — the OTD by cohort of measured promise, over time and split by date, zone, shift and service level. Same
 * cohort, same classes and same rule version as `GET /reports/otd`: the groups partition that cohort, so the total of a
 * trend or a breakdown is the figure of the report. Nothing is cached.
 */
@Injectable()
export class OtdSeriesService {
    constructor(private readonly repository: OtdSeriesRepository) {}

    async getTrend(filters: DeliveryPromiseFilters, granularity: OtdGranularity = OtdGranularity.DAY, now: Date = new Date()): Promise<OtdTrendDto> {
        assertSlaRange(filters.from, filters.to);
        const [rows, unmeasurable] = await Promise.all([this.repository.trend(filters, now, granularity), this.repository.countUnmeasurable(filters, now)]);
        const byPeriod = new Map(rows.map((row) => [row.key, row]));
        const points: OtdTrendPointDto[] = periodStarts(filters.from, filters.to, granularity, now).map((period) => ({
            period,
            ...toDto(groupRate(byPeriod.get(period) ?? emptyGroupCounts(), unmeasurable)),
        }));
        const total = groupRate(sumGroups(rows), unmeasurable);
        return {
            from: filters.from,
            to: filters.to,
            granularity,
            ...this.header(filters, now),
            unmeasurableCount: unmeasurable,
            nd: total.nd ? { reason: total.nd } : null,
            total: toDto(total),
            points,
            empty: isEmpty(rows, unmeasurable),
        };
    }

    async getBreakdown(filters: DeliveryPromiseFilters, by: OtdDimension, now: Date = new Date()): Promise<OtdBreakdownReportDto> {
        assertSlaRange(filters.from, filters.to);
        const [rows, unmeasurable] = await Promise.all([this.repository.breakdown(filters, now, by), this.repository.countUnmeasurable(filters, now)]);
        const ordered = by === OtdDimension.SHIFT ? [...rows].sort((a, b) => shiftRank(a.key) - shiftRank(b.key)) : rows;
        const total = groupRate(sumGroups(rows), unmeasurable);
        return {
            from: filters.from,
            to: filters.to,
            by,
            ...this.header(filters, now),
            unmeasurableCount: unmeasurable,
            nd: total.nd ? { reason: total.nd } : null,
            total: toDto(total),
            rows: ordered.map((row): OtdBreakdownRowDto => ({ key: row.key, label: row.label, ...toDto(groupRate(row, unmeasurable)) })),
            empty: isEmpty(rows, unmeasurable),
        };
    }

    private header(filters: DeliveryPromiseFilters, now: Date) {
        return {
            ruleVersion: PROMISE_OTD_RULE_VERSION,
            dateBasis: OTD_DATE_BASIS[OtdBasis.PROMISE],
            timeZone: OPERATING_TIME_ZONE,
            asOf: now.toISOString(),
            filters: appliedFilters(filters),
        };
    }
}

function shiftRank(key: string | null): number {
    const rank = SHIFT_ORDER.indexOf(key as never);
    return rank === -1 ? SHIFT_ORDER.length : rank;
}

/** Nothing to measure, exclude or flag: «Sin datos». */
function isEmpty(rows: readonly (GroupCounts | GroupRow)[], unmeasurable: number): boolean {
    const total = sumGroups(rows);
    return total.onTime + total.late + total.openOverdue + total.closedUndelivered + total.excludedByCancellation + unmeasurable === 0;
}
