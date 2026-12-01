import { Injectable } from '@nestjs/common';
import { todayInOperatingTimeZone } from '../../../modules/dispatch/dispatches/utils/operating-date.util.js';
import { SettingsService } from '../../../modules/settings/services/settings.service.js';
import { loadFinalReviewSettings } from '../../final-review/domain/final-review-timeline.js';
import { KpiRulesService } from '../../kpi-rules/services/kpi-rules.service.js';
import type { OperatingCalendar } from '../../planning/domain/operating-calendar.js';
import { COVERAGE_CALCULATION_VERSION, COVERAGE_KPI_CODE, coveragePct, isValidRange, trendDays } from '../domain/coverage-report.js';
import type { CoverageCasesParamsDto, CoverageCaseStatus, CoverageFiltersParamsDto } from '../dto/route-cutoff-coverage-params.dto.js';
import type {
    CoverageCaseDto,
    CoverageCountsDto,
    CoverageTrendPointDto,
    FindAllCoverageCasesResponseDto,
    RouteCutoffCoverageReportDto,
} from '../dto/route-cutoff-coverage-response.dto.js';
import { InvalidCoverageRangeException } from '../exceptions/index.js';
import { RouteCutoffCoverageRepository, type ConfirmationCutoffRow, type CoverageCaseRow } from '../repositories/route-cutoff-coverage.repository.js';

function countsOf(eligible: number, covered: number, excluded: number, hasSnapshot: boolean): CoverageCountsDto {
    const value = coveragePct(covered, eligible);
    return {
        eligible, covered, unrouted: eligible - covered, excluded, value,
        nd: value !== null ? null : hasSnapshot ? 'no_eligible_dispatches' : 'no_snapshot',
    };
}

const UNAVAILABLE_REASONS: Record<string, string> = {
    no_snapshot: 'No confirmation cutoff was taken in this period.',
    no_eligible_dispatches: 'No dispatch had to be on a route in this period.',
};

function toCase(row: CoverageCaseRow, status: CoverageCaseStatus): CoverageCaseDto {
    return {
        date: row.date,
        cutoffId: row.cutoffId,
        dispatchId: row.dispatchId,
        status,
        block: row.blockCode === null ? null : { code: row.blockCode, detail: row.blockDetail! },
        exclusion: row.exclusionCode === null ? null : { code: row.exclusionCode, detail: row.exclusionDetail! },
        routeBatchId: row.routeBatchId,
        routeVersion: row.routeVersion,
        windowStart: row.windowStart?.toISOString() ?? null,
        zoneId: row.zoneId,
        warehouseId: row.warehouseId,
        detailPath: `/dispatches/${row.dispatchId}/detail`,
    };
}

/** «Share of eligible dispatches with a confirmed route at the fixed cutoff», read from the frozen cutoffs. */
@Injectable()
export class RouteCutoffCoverageService {
    constructor(
        private readonly repository: RouteCutoffCoverageRepository,
        private readonly rules: KpiRulesService,
        private readonly settings: SettingsService,
    ) {}

    async report(params: CoverageFiltersParamsDto): Promise<RouteCutoffCoverageReportDto> {
        this.assertRange(params);
        const today = todayInOperatingTimeZone();
        const cutoffs = new Map((await this.repository.findCutoffs(params)).map((row) => [row.date, row]));
        const days = trendDays(params.from, params.to, today, await this.calendar(), new Set(cutoffs.keys()));
        const trend = days.map((date) => this.toPoint(date, cutoffs.get(date)));

        // The totals add numerators and denominators: a day with little demand does not weigh like a busy one.
        const sum = (pick: (row: ConfirmationCutoffRow) => number) => [...cutoffs.values()].reduce((total, row) => total + pick(row), 0);
        const totals = countsOf(sum((row) => row.eligible), sum((row) => row.covered), sum((row) => row.excluded), cutoffs.size > 0);

        return {
            calculationVersion: COVERAGE_CALCULATION_VERSION,
            from: params.from,
            to: params.to,
            ...totals,
            daysWithSnapshot: cutoffs.size,
            // A route day later than today may still get its cutoff; it is not missing yet.
            daysWithoutSnapshot: trend.filter((point) => point.cutoff === null).length,
            evaluation: await this.rules.evaluate(COVERAGE_KPI_CODE, {
                date: params.to < today ? params.to : today,
                zoneId: params.zoneId,
                value: totals.value ?? undefined,
                sample: totals.eligible,
                unavailableReason: totals.nd === null ? undefined : UNAVAILABLE_REASONS[totals.nd],
            }),
            trend,
        };
    }

    async cases(params: CoverageCasesParamsDto): Promise<FindAllCoverageCasesResponseDto> {
        this.assertRange(params);
        const total = await this.repository.countCases(params, params.status);
        const rows = await this.repository.findCases(params, params.status, params.limit, (params.page - 1) * params.limit);
        return {
            data: rows.map((row) => toCase(row, params.status)),
            meta: { page: params.page, limit: params.limit, total, pages: Math.ceil(total / params.limit) },
        };
    }

    private toPoint(date: string, row: ConfirmationCutoffRow | undefined): CoverageTrendPointDto {
        if (row === undefined) return { date, cutoff: null, ...countsOf(0, 0, 0, false) };
        return {
            date,
            ...countsOf(row.eligible, row.covered, row.excluded, true),
            cutoff: {
                id: row.id,
                cutoffAt: row.cutoffAt.toISOString(),
                snapshotAt: row.snapshotAt.toISOString(),
                reviewEndTime: row.reviewEndTime,
                routeCutoffTime: row.routeCutoffTime,
                eligibilityRuleVersion: row.eligibilityRuleVersion,
                eligibilityWindowMinutes: row.eligibilityWindowMinutes,
            },
        };
    }

    /** The calendar says which days should have had a cutoff; without a valid one only the taken ones are listed. */
    private async calendar(): Promise<OperatingCalendar | null> {
        return (await loadFinalReviewSettings(this.settings)).values?.calendar ?? null;
    }

    private assertRange(params: CoverageFiltersParamsDto): void {
        if (!isValidRange(params.from, params.to)) throw new InvalidCoverageRangeException();
    }
}
