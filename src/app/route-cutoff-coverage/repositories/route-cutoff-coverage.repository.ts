import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { OPERATING_TIMEZONE } from '../../planning/domain/operating-calendar.js';
import { BLOCK_REASON_CODES } from '../domain/confirmation-universe.js';
import type { CoverageCaseStatus, CoverageFiltersParamsDto } from '../dto/route-cutoff-coverage-params.dto.js';

export interface ConfirmationCutoffRow {
    date: string;
    id: number;
    cutoffAt: Date;
    snapshotAt: Date;
    reviewEndTime: string;
    routeCutoffTime: string;
    eligibilityRuleVersion: number;
    eligibilityWindowMinutes: number;
    eligible: number;
    covered: number;
    excluded: number;
}

export interface CoverageCaseRow {
    date: string;
    cutoffId: number;
    dispatchId: number;
    universeStatus: 'eligible' | 'excluded';
    covered: boolean | null;
    blockCode: string | null;
    blockDetail: string | null;
    exclusionCode: string | null;
    exclusionDetail: string | null;
    routeBatchId: number | null;
    routeVersion: number | null;
    windowStart: Date | null;
    zoneId: number | null;
    warehouseId: number | null;
}

/** The only cutoffs of the indicator: the scheduled ones of the confirmation deadline, one per route day. */
const OFFICIAL = `c.cutoff_kind = 'confirmation_deadline' AND c.trigger_type = 'scheduled' AND c.shift_date BETWEEN $1::date AND $2::date`;

/** Zone and shift, as the dispatch had them at the cutoff. `$3` zone, `$4` shift. */
const ITEM_FILTERS = `($3::int IS NULL OR i.delivery_zone_id = $3::int)
    AND ($4::text IS NULL OR CASE WHEN i.scheduled_window_start IS NULL THEN NULL
                                  WHEN EXTRACT(HOUR FROM i.scheduled_window_start AT TIME ZONE '${OPERATING_TIMEZONE}') < 12 THEN 'morning'
                                  ELSE 'afternoon' END = $4::text)`;

const STATUS_CONDITION: Record<CoverageCaseStatus, string> = {
    unrouted: `i.universe_status = 'eligible' AND i.route_confirmed_at_cutoff IS FALSE`,
    covered: `i.universe_status = 'eligible' AND i.route_confirmed_at_cutoff IS TRUE`,
    excluded: `i.universe_status = 'excluded'`,
};

/** The order of the blocks in the queue: the codes are constants of this module, never user text. */
const BLOCK_RANK = `COALESCE(array_position(ARRAY[${BLOCK_REASON_CODES.map((code) => `'${code}'`).join(', ')}]::text[], i.block_reason_code::text), ${BLOCK_REASON_CODES.length + 1})`;

const filterParams = (filters: CoverageFiltersParamsDto) => [filters.from, filters.to, filters.zoneId ?? null, filters.shift ?? null];

/** Read side of the coverage at the confirmation deadline. Only frozen rows: today's statuses never rebuild a past day. */
@Injectable()
export class RouteCutoffCoverageRepository {
    constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

    /** One row per cutoff of the range, with its counts after the filters (a cutoff with nothing after them still counts as taken). */
    async findCutoffs(filters: CoverageFiltersParamsDto): Promise<ConfirmationCutoffRow[]> {
        return await this.dataSource.query(
            `SELECT to_char(c.shift_date, 'YYYY-MM-DD') AS date, c.planning_cutoff_id AS id, c.cutoff_at AS "cutoffAt",
                    c.snapshot_at AS "snapshotAt", fr.review_end_time AS "reviewEndTime", rc.cutoff_time AS "routeCutoffTime",
                    c.eligibility_rule_version AS "eligibilityRuleVersion", c.eligibility_window_minutes AS "eligibilityWindowMinutes",
                    COUNT(i.planning_cutoff_dispatch_id) FILTER (WHERE ${STATUS_CONDITION.covered} OR ${STATUS_CONDITION.unrouted})::int AS eligible,
                    COUNT(i.planning_cutoff_dispatch_id) FILTER (WHERE ${STATUS_CONDITION.covered})::int AS covered,
                    COUNT(i.planning_cutoff_dispatch_id) FILTER (WHERE ${STATUS_CONDITION.excluded})::int AS excluded
               FROM planning_cutoffs c
               JOIN final_review_end_time_versions fr ON fr.final_review_end_time_version_id = c.final_review_end_time_version_id
               JOIN route_cutoff_time_versions rc ON rc.route_cutoff_time_version_id = c.route_cutoff_time_version_id
               LEFT JOIN planning_cutoff_dispatches i ON i.planning_cutoff_id = c.planning_cutoff_id AND ${ITEM_FILTERS}
              WHERE ${OFFICIAL}
              GROUP BY c.planning_cutoff_id, fr.review_end_time, rc.cutoff_time
              ORDER BY c.shift_date`,
            filterParams(filters),
        );
    }

    async countCases(filters: CoverageFiltersParamsDto, status: CoverageCaseStatus): Promise<number> {
        const [row]: { total: number }[] = await this.dataSource.query(
            `SELECT COUNT(*)::int AS total
               FROM planning_cutoffs c
               JOIN planning_cutoff_dispatches i ON i.planning_cutoff_id = c.planning_cutoff_id
              WHERE ${OFFICIAL} AND ${ITEM_FILTERS} AND ${STATUS_CONDITION[status]}`,
            filterParams(filters),
        );
        return row.total;
    }

    /** The queue: the earliest window first (none last), then the most blocked. */
    async findCases(filters: CoverageFiltersParamsDto, status: CoverageCaseStatus, limit: number, offset: number): Promise<CoverageCaseRow[]> {
        return await this.dataSource.query(
            `SELECT to_char(c.shift_date, 'YYYY-MM-DD') AS date, c.planning_cutoff_id AS "cutoffId", i.dispatch_id AS "dispatchId",
                    i.universe_status AS "universeStatus", i.route_confirmed_at_cutoff AS covered,
                    i.block_reason_code AS "blockCode", i.block_reason_detail AS "blockDetail",
                    i.exclusion_code AS "exclusionCode", i.exclusion_detail AS "exclusionDetail",
                    i.route_batch_id AS "routeBatchId", i.route_version AS "routeVersion", i.scheduled_window_start AS "windowStart",
                    i.delivery_zone_id AS "zoneId", i.origin_warehouse_id AS "warehouseId"
               FROM planning_cutoffs c
               JOIN planning_cutoff_dispatches i ON i.planning_cutoff_id = c.planning_cutoff_id
              WHERE ${OFFICIAL} AND ${ITEM_FILTERS} AND ${STATUS_CONDITION[status]}
              ORDER BY i.scheduled_window_start ASC NULLS LAST, ${BLOCK_RANK}, c.shift_date, i.dispatch_id
              LIMIT $5 OFFSET $6`,
            [...filterParams(filters), limit, offset],
        );
    }
}
