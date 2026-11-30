import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { DispatchNotFoundException } from '../../../modules/dispatch/dispatches/exceptions/dispatch-not-found.exception.js';
import { todayInOperatingTimeZone } from '../../../modules/dispatch/dispatches/utils/operating-date.util.js';
import { percentage } from '../../delivery-promise/domain/percentage.js';
import { KpiRulesService } from '../../kpi-rules/services/kpi-rules.service.js';
import { DELAY_RULE_VERSION, DelayCause, ReportGranularity, isValidRange } from '../domain/fleet-exposure.js';
import type { ConfirmDelayCauseDto, DelayCasesParamsDto, ExposureFiltersParamsDto } from '../dto/fleet-exposure-params.dto.js';
import type {
    DelayByCauseDto, DelayCasesDto, DelayCauseConfirmedDto, DelayCauseHistoryDto, DelayFiguresDto, DriverDelayReportDto, DriverDelayRowDto, DriverDelayRowsDto,
} from '../dto/fleet-exposure-response.dto.js';
import { DelayCauseNotApplicableException, InvalidExposureRangeException } from '../exceptions/index.js';
import { DriverDelaysRepository, type DelayCounts } from '../repositories/driver-delays.repository.js';
import { pageMeta } from './fleet-failures.service.js';

export const DELAY_KPI_CODE = 'driver_attributable_delay_rate';
const NO_OPPORTUNITIES = 'no_opportunities';

/** Every cause with its count, 0 included. */
function countsByCause(found: Record<string, number>): DelayByCauseDto {
    const counts: DelayByCauseDto = {
        driver_controllable: 0, impossible_route: 0, vehicle_failure: 0, customer_change: 0, force_majeure: 0, other_external: 0, unattributed: 0,
    };
    for (const cause of Object.values(DelayCause)) counts[cause] = found[cause] ?? 0;
    return counts;
}

/**
 * ST-386.2 (ES-386) — late deliveries with a cause a person confirmed as under the driver's control, over every opportunity a
 * driver could execute. Nothing is attributed automatically, a late one without confirmation is shown as unattributed, drivers are
 * listed by name and a small sample is not judged.
 */
@Injectable()
export class DriverDelaysService {
    constructor(
        @InjectDataSource() private readonly dataSource: DataSource,
        private readonly repository: DriverDelaysRepository,
        private readonly rules: KpiRulesService,
    ) {}

    async report(params: ExposureFiltersParamsDto, now: Date = new Date()): Promise<DriverDelayReportDto> {
        this.assertRange(params.from, params.to);
        const [totals, trend] = await Promise.all([
            this.repository.totals(params, now),
            this.repository.trend(params, now, params.granularity ?? ReportGranularity.WEEK),
        ]);
        return {
            ruleVersion: DELAY_RULE_VERSION,
            asOf: now,
            from: params.from,
            to: params.to,
            unit: 'percentage',
            ...await this.judged(totals, params),
            byCause: countsByCause(totals.byCause),
            notExecutable: totals.notExecutable,
            withoutClosingTime: totals.withoutClosingTime,
            trend: trend.map((point) => ({ ...point, value: percentage(point.attributable, point.opportunities) })),
        };
    }

    /** Each driver with their own sample. Compare them only under the same zone and shift filters. */
    async drivers(params: ExposureFiltersParamsDto, now: Date = new Date()): Promise<DriverDelayRowsDto> {
        this.assertRange(params.from, params.to);
        const total = await this.repository.countDrivers(params, now);
        const rows = await this.repository.drivers(params, now, params.limit, (params.page - 1) * params.limit);
        const data: DriverDelayRowDto[] = [];
        for (const row of rows) data.push({ driverId: row.driverId, driverName: row.driverName, ...await this.judged(row, params) });
        return { data, meta: pageMeta(params.page, params.limit, total) };
    }

    async cases(params: DelayCasesParamsDto, now: Date = new Date()): Promise<DelayCasesDto> {
        this.assertRange(params.from, params.to);
        const driverId = params.driverId ?? null;
        const cause = params.cause ?? null;
        const total = await this.repository.countCases(params, now, driverId, cause);
        const data = await this.repository.cases(params, now, driverId, cause, params.limit, (params.page - 1) * params.limit);
        return { data, meta: pageMeta(params.page, params.limit, total) };
    }

    async history(dispatchId: number): Promise<DelayCauseHistoryDto> {
        const found: unknown[] = await this.dataSource.query(`SELECT 1 FROM dispatches WHERE dispatch_id = $1`, [dispatchId]);
        if (found.length === 0) throw new DispatchNotFoundException();
        return { data: await this.repository.history(dispatchId) };
    }

    /** Adds a confirmation; the previous ones stay as history. The driver is the one the indicator holds responsible, not chosen. */
    async confirm(dispatchId: number, userId: number, dto: ConfirmDelayCauseDto, now: Date = new Date()): Promise<DelayCauseConfirmedDto> {
        return await this.dataSource.transaction(async (manager) => {
            const found: unknown[] = await manager.query(`SELECT 1 FROM dispatches WHERE dispatch_id = $1 FOR UPDATE`, [dispatchId]);
            if (found.length === 0) throw new DispatchNotFoundException();
            const opportunity = await this.repository.lateOpportunity(manager, dispatchId, now);
            if (!opportunity) throw new DelayCauseNotApplicableException();
            const [row]: { confirmed_at: Date }[] = await manager.query(
                `INSERT INTO dispatch_delay_causes (dispatch_id, dispatch_promise_event_id, driver_id, confirmed_by_user_id, cause, reason)
                 VALUES ($1, $2, $3, $4, $5, $6) RETURNING confirmed_at`,
                [dispatchId, opportunity.dispatchPromiseEventId, opportunity.driverId, userId, dto.cause, dto.reason],
            );
            return {
                id: dispatchId, dispatchId, driverId: opportunity.driverId, cause: dto.cause, reason: dto.reason,
                confirmedByUserId: userId, confirmedAt: row!.confirmed_at,
            };
        });
    }

    /** The rate of some counts and what the rule of the indicator says about it; under its minimum sample it is not judged. */
    private async judged(counts: DelayCounts, params: ExposureFiltersParamsDto): Promise<DelayFiguresDto> {
        const value = percentage(counts.attributable, counts.opportunities);
        const today = todayInOperatingTimeZone();
        const evaluation = await this.rules.evaluate(DELAY_KPI_CODE, {
            date: params.to < today ? params.to : today,
            zoneId: params.zoneId,
            value: value ?? undefined,
            sample: counts.opportunities,
            unavailableReason: value === null ? NO_OPPORTUNITIES : undefined,
        });
        return {
            value,
            nd: value === null ? NO_OPPORTUNITIES : null,
            opportunities: counts.opportunities,
            late: counts.late,
            attributable: counts.attributable,
            unattributed: counts.unattributed,
            evaluation,
        };
    }

    private assertRange(from: string, to: string): void {
        if (!isValidRange(from, to)) throw new InvalidExposureRangeException();
    }
}
