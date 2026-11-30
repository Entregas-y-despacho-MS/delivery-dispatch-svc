import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { todayInOperatingTimeZone } from '../../../modules/dispatch/dispatches/utils/operating-date.util.js';
import { VehicleFailureAlreadyVoidedException, VehicleFailureNotFoundException } from '../../../modules/fleet/vehicle-exposure/exceptions/index.js';
import type { KpiEvaluationDto } from '../../kpi-rules/dto/kpi-rules-response.dto.js';
import { KpiRulesService } from '../../kpi-rules/services/kpi-rules.service.js';
import { FLEET_RULE_VERSION, ReportGranularity, isValidRange, ratePerHundred } from '../domain/fleet-exposure.js';
import type { ExposureFiltersParamsDto, ExposurePageParamsDto } from '../dto/fleet-exposure-params.dto.js';
import type { FleetFailureEventsDto, FleetFailureReportDto, FleetVehicleDto, FleetVehiclesDto, VehicleFailureVoidedDto } from '../dto/fleet-exposure-response.dto.js';
import { InvalidExposureRangeException } from '../exceptions/index.js';
import { FleetFailuresRepository } from '../repositories/fleet-failures.repository.js';

export const FLEET_KPI_CODE = 'vehicle_breakdown_rate';
const NO_EXPOSURE = 'no_operating_days';

export function pageMeta(page: number, limit: number, total: number): { page: number; limit: number; total: number; pages: number } {
    return { page, limit, total, pages: Math.ceil(total / limit) };
}

/**
 * ST-386.2 (ES-386) — mechanical breakdowns per 100 vehicle-days, with the trend, the list of plates and everything registered for
 * one of them. The inspection alert by number of breakdowns is another thing (the extra alert of the KPI rule): it never changes
 * this rate.
 */
@Injectable()
export class FleetFailuresService {
    constructor(
        @InjectDataSource() private readonly dataSource: DataSource,
        private readonly repository: FleetFailuresRepository,
        private readonly rules: KpiRulesService,
    ) {}

    async report(params: ExposureFiltersParamsDto): Promise<FleetFailureReportDto> {
        this.assertRange(params.from, params.to);
        const [totals, leftOut, trend] = await Promise.all([
            this.repository.totals(params),
            this.repository.leftOut(params),
            this.repository.trend(params, params.granularity ?? ReportGranularity.WEEK),
        ]);
        const value = ratePerHundred(totals.failures, totals.vehicleDays);
        const evaluation = await this.judged(value, totals.vehicleDays, params);
        return {
            ruleVersion: FLEET_RULE_VERSION,
            from: params.from,
            to: params.to,
            unit: 'per_100_vehicle_days',
            value,
            nd: value === null ? NO_EXPOSURE : null,
            failures: totals.failures,
            vehicleDays: totals.vehicleDays,
            vehicles: totals.vehicles,
            reconstructedDays: totals.reconstructedDays,
            leftOut,
            evaluation,
            trend: trend.map((point) => ({ ...point, value: ratePerHundred(point.failures, point.vehicleDays) })),
        };
    }

    async vehicles(params: ExposureFiltersParamsDto): Promise<FleetVehiclesDto> {
        this.assertRange(params.from, params.to);
        const total = await this.repository.countVehicles(params);
        const rows = await this.repository.vehicles(params, params.limit, (params.page - 1) * params.limit);
        const data: FleetVehicleDto[] = [];
        for (const row of rows) {
            const value = ratePerHundred(row.failures, row.vehicleDays);
            data.push({ ...row, value, evaluation: await this.judged(value, row.vehicleDays, params) });
        }
        return { data, meta: pageMeta(params.page, params.limit, total) };
    }

    async events(vehicleId: number, params: ExposurePageParamsDto): Promise<FleetFailureEventsDto> {
        this.assertRange(params.from, params.to);
        const total = await this.repository.countEvents(vehicleId, params.from, params.to);
        const rows = await this.repository.events(vehicleId, params.from, params.to, params.limit, (params.page - 1) * params.limit);
        return {
            data: rows.map((row) => ({
                ...row,
                // Whether the row can be in the numerator; it still needs its vehicle-day inside the filters of the report.
                countsAsFailure: row.classification === 'mechanical_breakdown' && row.voidedAt === null && row.routeBatchId !== null,
            })),
            meta: pageMeta(params.page, params.limit, total),
        };
    }

    /** A wrong or repeated failure is never deleted: it is voided once, with the reason and who did it. */
    async void(failureId: number, userId: number, reason: string): Promise<VehicleFailureVoidedDto> {
        await this.dataSource.transaction(async (manager) => {
            const voided = await this.repository.voidFailure(manager, failureId, userId, reason);
            if (voided === null) throw new VehicleFailureNotFoundException();
            if (!voided) throw new VehicleFailureAlreadyVoidedException();
        });
        return { id: failureId, voided: true };
    }

    /**
     * What the rule of the indicator says about a rate; under its minimum sample it is not judged. The rule is the one of the last
     * day of the period (not after today): a later rule never repaints the past.
     */
    private async judged(value: number | null, vehicleDays: number, params: ExposureFiltersParamsDto): Promise<KpiEvaluationDto> {
        const today = todayInOperatingTimeZone();
        return await this.rules.evaluate(FLEET_KPI_CODE, {
            date: params.to < today ? params.to : today,
            zoneId: params.zoneId,
            value: value ?? undefined,
            sample: vehicleDays,
            unavailableReason: value === null ? NO_EXPOSURE : undefined,
        });
    }

    private assertRange(from: string, to: string): void {
        if (!isValidRange(from, to)) throw new InvalidExposureRangeException();
    }
}
