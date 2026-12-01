import { ApiExtraModels, ApiProperty, getSchemaPath } from '@nestjs/swagger';
import { OtdBasis } from '../domain/otd-basis.js';
import { KpiEvaluationDto } from '../../kpi-rules/dto/kpi-rules-response.dto.js';

export class AppliedFiltersDto {
    @ApiProperty({ type: 'integer', nullable: true, description: 'Zone filter that was applied; null when none' })
    zoneId!: number | null;

    @ApiProperty({ type: 'integer', nullable: true, description: 'Service-level filter that was applied; null when none' })
    serviceLevelId!: number | null;

    @ApiProperty({ type: String, nullable: true, description: 'Status filter that was applied; null when none' })
    status!: string | null;
}

export class ExcludedCancellationsDto {
    @ApiProperty({ type: 'integer', minimum: 0, example: 3, description: 'Cancelled dispatches left out of the rate because they were cancelled on or before the end of the promise in force when they were cancelled' })
    count!: number;

    @ApiProperty({ type: String, example: 'cancelled_before_promise_expired', description: 'The rule that excluded them. A cancellation after the promise expired stays in the denominator as not on time' })
    reason!: string;
}

export class OtdMetricsDto {
    @ApiProperty({ type: 'integer', minimum: 0, example: 35, description: 'Numerator: eligible dispatches delivered inside their committed window (both ends included)' })
    numerator!: number;

    @ApiProperty({ type: 'integer', minimum: 0, example: 42, description: 'Denominator: the eligible universe. For `basis=promise`, the delivery dispatches whose MEASURED promise (from the promise history) expired inside the range, open and not delivered ones included. For `basis=deliveredAt`, the delivered ones closed inside the range' })
    denominator!: number;

    @ApiProperty({ type: 'integer', minimum: 0, example: 42, description: 'Sample size of the rate; the same figure as `denominator`, shown with the rate' })
    n!: number;

    @ApiProperty({ type: 'number', format: 'double', nullable: true, minimum: 0, maximum: 100, example: 83.3, description: 'numerator / denominator as a percentage with one decimal; 100 only when none is out of the window. null (shown as "Sin datos") when the denominator is 0, never 0' })
    percentage!: number | null;

    @ApiProperty({ type: 'integer', minimum: 0, example: 7, description: 'Eligible dispatches that were not delivered inside the window (delivered late, still open, not delivered, returned or cancelled after the promise expired)' })
    notOnTimeCount!: number;

    @ApiProperty({ type: 'integer', minimum: 0, example: 1, description: 'Only with `basis=deliveredAt`: delivered dispatches without a valid window (missing, or ending before it starts), shown apart: they are neither in the denominator nor counted as 0. Always 0 with `basis=promise`: a delivery with no valid window has no promise in the history, so it is not measured' })
    invalidWindowCount!: number;

    @ApiProperty({ type: ExcludedCancellationsDto, description: 'Cancellations excluded from the denominator, with the reason' })
    excludedCancellations!: ExcludedCancellationsDto;

    @ApiProperty({ type: 'integer', minimum: 0, example: 0, description: 'Always 0 with `basis=promise` and `basis=deliveredAt` since ST-383.2: kept so the contract does not change. A delivery with no promise history is counted in `promise.unmeasurableCount` instead, and makes the rate N/D' })
    unreconstructableCancellationCount!: number;

    @ApiProperty({ type: 'integer', minimum: 0, example: 4, description: 'With `basis=promise`: the deliveries of the cohort whose window was changed AFTER their promise expired (the expired promise is the one measured; same figure as `promise.replacedAfterExpiryCount`). With `basis=deliveredAt`: delivered dispatches whose window was changed at any time, measured against the window in force' })
    rescheduledPromiseCount!: number;
}

export class AttemptCoverageDto {
    @ApiProperty({ type: String, format: 'date-time', nullable: true, description: 'First moment the attempts can be rebuilt from (the first status event the backend wrote with the previous status). null when there is none yet' })
    from!: string | null;

    @ApiProperty({ type: Boolean, description: 'true when the whole range starts on or after `from`. false when it starts earlier, or when `from` is null (nothing instrumented yet): the rate is then N/D' })
    complete!: boolean;
}

export class FirstAttemptDto {
    @ApiProperty({ type: Boolean, example: false, description: 'false when the first-attempt rate is N/D: the range starts before the instrumented period (`coverage.complete` false) or it was not computed. true with a null `percentage` means "Sin datos" (nothing to measure)' })
    available!: boolean;

    @ApiProperty({ type: String, nullable: true, example: 'attempt_coverage_incomplete', description: 'Why the rate is N/D (`attempt_coverage_incomplete`, `attempt_not_normalized`); null when it is available' })
    reason!: string | null;

    @ApiProperty({ type: 'integer', minimum: 0, example: 30, description: 'Numerator: dispatches whose first attempt ended delivered (on time, late, or with no valid window to tell)' })
    numerator!: number;

    @ApiProperty({ type: 'integer', minimum: 0, example: 40, description: 'Denominator: dispatches whose first attempt already happened and could be rebuilt. Those still waiting for their first chance are not in it' })
    denominator!: number;

    @ApiProperty({ type: 'integer', minimum: 0, example: 40, description: 'Sample size of the rate; the same figure as `denominator`' })
    n!: number;

    @ApiProperty({ type: 'number', format: 'double', nullable: true, minimum: 0, maximum: 100, example: 75, description: 'numerator / denominator as a percentage with one decimal; null (N/D or "Sin datos") when the coverage is incomplete or the denominator is 0, never 0' })
    percentage!: number | null;

    @ApiProperty({ type: 'integer', minimum: 0, description: 'First attempt delivered inside the committed window' })
    onTimeCount!: number;

    @ApiProperty({ type: 'integer', minimum: 0, description: 'First attempt delivered outside the committed window. It counts in the numerator and is shown apart so it is not mistaken for OTD' })
    lateCount!: number;

    @ApiProperty({ type: 'integer', minimum: 0, description: 'First attempt delivered but the dispatch has no valid window, so on time or late cannot be told' })
    deliveredWithoutWindowCount!: number;

    @ApiProperty({ type: 'integer', minimum: 0, description: 'First attempt failed (`not_delivered` or an incident whose reason consumes an attempt)' })
    failedCount!: number;

    @ApiProperty({ type: 'integer', minimum: 0, description: 'Dispatches with no attempt to measure: their first chance has not happened yet, or they were cancelled or returned before any attempt. Out of the denominator' })
    noAttemptYetCount!: number;

    @ApiProperty({ type: 'integer', minimum: 0, description: 'Dispatches whose event history does not allow rebuilding their attempts: out of the denominator' })
    notReconstructableCount!: number;

    @ApiProperty({ type: String, example: 'promise_window_end', description: 'The date a dispatch is placed in the range by: the end of its promise window; without one, its closing time, else its creation. The same universe for both `basis` values of the OTD' })
    dateBasis!: string;

    @ApiProperty({ type: AttemptCoverageDto, description: 'The period the attempts can be rebuilt for' })
    coverage!: AttemptCoverageDto;
}

export class OtdBreakdownDto {
    @ApiProperty({ type: 'integer', minimum: 0, example: 35, description: 'Delivered inside the promised window (both ends included). The numerator of the rate' })
    onTime!: number;

    @ApiProperty({ type: 'integer', minimum: 0, example: 3, description: 'Delivered, but outside the promised window (a delivered one with no closing time is counted here, never as on time)' })
    late!: number;

    @ApiProperty({ type: 'integer', minimum: 0, example: 2, description: 'Not finished yet (active, or waiting for a new window) with its promise expired. It stays in the denominator and counts as a miss' })
    openOverdue!: number;

    @ApiProperty({ type: 'integer', minimum: 0, example: 2, description: 'Finished without a delivery (failed, returned, or cancelled after the promise expired). Shown apart so they are not mistaken for late deliveries' })
    closedUndelivered!: number;
}

export class OtdNdDto {
    @ApiProperty({ type: String, enum: ['no_valid_cohort', 'history_coverage_incomplete'], example: 'no_valid_cohort', description: '`no_valid_cohort`: no delivery whose promise expired in the range is left to measure. `history_coverage_incomplete`: some deliveries of the range have no promise history (see `unmeasurableCount`), so the rate would be over an incomplete cohort' })
    reason!: string;
}

export class PromiseOtdDetailDto {
    @ApiProperty({ type: OtdBreakdownDto, description: 'The cohort split in classes that never overlap: each delivery is in exactly one. `onTime + late + openOverdue + closedUndelivered` is the denominator' })
    breakdown!: OtdBreakdownDto;

    @ApiProperty({ type: 'integer', minimum: 0, example: 1, description: 'Deliveries of the cohort whose promise was changed after it expired: the expired promise is the one measured, so the change does not hide the miss' })
    replacedAfterExpiryCount!: number;

    @ApiProperty({ type: 'integer', minimum: 0, example: 0, description: 'Deliveries of the cohort measured from a promise history rebuilt from older logs (not written when the promise was made)' })
    reconstructedCount!: number;

    @ApiProperty({ type: 'integer', minimum: 0, example: 0, description: 'Notified deliveries of the range with no promise history: they cannot be measured. Above 0 the rate is N/D (`nd.reason` = `history_coverage_incomplete`)' })
    unmeasurableCount!: number;
}

@ApiExtraModels(OtdNdDto, PromiseOtdDetailDto, KpiEvaluationDto)
export class OtdReportDto {
    @ApiProperty({ type: String, example: 'otd-promise-v1', description: 'Version of the rule that produced the figure (cohort, classification and N/D conditions). Store it with the figure to compare later ones with the same rule' })
    ruleVersion!: string;

    @ApiProperty({ nullable: true, allOf: [{ $ref: getSchemaPath(OtdNdDto) }], description: 'Why the rate is N/D; null when it can be shown. When it is set, `metrics.percentage` is null' })
    nd!: OtdNdDto | null;

    @ApiProperty({ nullable: true, allOf: [{ $ref: getSchemaPath(PromiseOtdDetailDto) }], description: 'Classes of the cohort and the counts of the promise history. Only with `basis=promise`; null with `basis=deliveredAt`' })
    promise!: PromiseOtdDetailDto | null;

    @ApiProperty({ type: String, format: 'date', example: '2026-11-01', description: 'First Bolivia day of the range, inclusive (YYYY-MM-DD)' })
    from!: string;

    @ApiProperty({ type: String, format: 'date', example: '2026-11-30', description: 'Last Bolivia day of the range, inclusive (YYYY-MM-DD)' })
    to!: string;

    @ApiProperty({ enum: OtdBasis, description: 'Which rate this is: `promise` is the OTD by cohort of expired promise, `deliveredAt` the historic punctuality of completed deliveries (ES-54 semantics)' })
    basis!: OtdBasis;

    @ApiProperty({ type: String, example: 'promise_window_end', description: 'The date the rate was measured on: `promise_window_end` or `closed_at`' })
    dateBasis!: string;

    @ApiProperty({ type: String, example: 'America/La_Paz', description: 'Time zone of the days of the range' })
    timeZone!: string;

    @ApiProperty({ type: String, format: 'date-time', description: 'The moment the query ran: a promise counts as expired when it ended before it' })
    asOf!: string;

    @ApiProperty({ type: AppliedFiltersDto, description: 'The filters this answer was computed with' })
    filters!: AppliedFiltersDto;

    @ApiProperty({ type: OtdMetricsDto, description: 'The rate with its numerator, denominator, sample size, invalid windows and excluded cancellations' })
    metrics!: OtdMetricsDto;

    @ApiProperty({ type: FirstAttemptDto, description: 'Delivery at the first attempt, rebuilt from the status events: the rate with its counts and the coverage of the instrumented period. N/D (`available` false, with its `reason`) when the range starts before that period, or when the attempts were not read' })
    firstAttempt!: FirstAttemptDto;

    @ApiProperty({ type: Boolean, description: 'true when the filters leave nothing to measure (denominator 0 and nothing excluded): the screen shows "Sin datos"' })
    empty!: boolean;

    @ApiProperty({ type: String, nullable: true, example: 'delivery_promise_compliance', description: 'Code of the indicator of ES-388 this figure is (`GET /kpi-rules/:code/history`). Only with `basis=promise`; null with `basis=deliveredAt`, which is the historic punctuality of ES-54, another rate with no rule' })
    kpiCode!: string | null;

    @ApiProperty({ type: Boolean, description: 'true when a service-level or status filter narrowed the cohort: a cut is not the indicator, so `evaluation` is null. A zone filter does not count: the rule of that zone applies' })
    filtered!: boolean;

    @ApiProperty({ allOf: [{ $ref: getSchemaPath(KpiEvaluationDto) }], nullable: true, description: 'Semantic status against the rule in force on the last day of the period (today when the period is still running; the rule of the zone when `zoneId` is given). null with `basis=deliveredAt` or when the cohort was filtered by service level or status' })
    evaluation!: KpiEvaluationDto | null;

    @ApiProperty({ type: 'integer', nullable: true, description: 'Version of the rule that produced the status; null with no rule or no evaluation. The same version the web and the export show' })
    ruleVersionId!: number | null;
}
