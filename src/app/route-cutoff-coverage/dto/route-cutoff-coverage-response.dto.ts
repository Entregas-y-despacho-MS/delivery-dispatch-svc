import { ApiExtraModels, ApiProperty, getSchemaPath } from '@nestjs/swagger';
import { PaginationResponseDto } from '../../../shared/dto/index.js';
import { KpiEvaluationDto } from '../../kpi-rules/dto/kpi-rules-response.dto.js';
import { COVERAGE_CASE_STATUSES, type CoverageCaseStatus } from './route-cutoff-coverage-params.dto.js';

export class ConfirmationCutoffDto {
    @ApiProperty({ type: 'integer', description: 'ID of the frozen cutoff' })
    id!: number;

    @ApiProperty({ type: String, format: 'date-time', description: 'Confirmation deadline: only routes approved until this instant count' })
    cutoffAt!: string;

    @ApiProperty({ type: String, format: 'date-time', description: 'Instant the state was read and frozen' })
    snapshotAt!: string;

    @ApiProperty({ type: String, description: 'Confirmation deadline (`final_review_end_time`, HH:mm) that ruled' })
    reviewEndTime!: string;

    @ApiProperty({ type: String, description: 'Planning cutoff time (`route_cutoff_time`, HH:mm) that ruled' })
    routeCutoffTime!: string;

    @ApiProperty({ type: 'integer', description: 'Version of the eligibility rule' })
    eligibilityRuleVersion!: number;

    @ApiProperty({ type: 'integer', description: 'Customer response window (minutes) used for eligibility' })
    eligibilityWindowMinutes!: number;
}

export class CoverageCountsDto {
    @ApiProperty({ type: 'integer', description: 'Denominator and sample: dispatches that had to be on a route' })
    eligible!: number;

    @ApiProperty({ type: 'integer', description: 'Numerator: eligible dispatches on a route confirmed by the cutoff' })
    covered!: number;

    @ApiProperty({ type: 'integer', description: 'Eligible dispatches with no confirmed route: `eligible - covered`' })
    unrouted!: number;

    @ApiProperty({ type: 'integer', description: 'Dispatches of the day left out of the denominator, with their reason' })
    excluded!: number;

    @ApiProperty({ type: 'number', format: 'double', nullable: true, description: '`covered / eligible` in percent, two decimals; null is N/D, never 0' })
    value!: number | null;

    @ApiProperty({ type: String, nullable: true, description: 'Cause of the N/D: `no_snapshot` (no cutoff was taken) or `no_eligible_dispatches`; null when there is a value' })
    nd!: string | null;
}

@ApiExtraModels(ConfirmationCutoffDto)
export class CoverageTrendPointDto extends CoverageCountsDto {
    @ApiProperty({ type: String, format: 'date', description: 'Route day (YYYY-MM-DD)' })
    date!: string;

    @ApiProperty({ allOf: [{ $ref: getSchemaPath(ConfirmationCutoffDto) }], nullable: true, description: 'The cutoff of the day; null when none was taken (the day is never rebuilt)' })
    cutoff!: ConfirmationCutoffDto | null;
}

export class RouteCutoffCoverageReportDto extends CoverageCountsDto {
    @ApiProperty({ type: String, description: 'Version of the calculation' })
    calculationVersion!: string;

    @ApiProperty({ type: String, format: 'date', description: 'First route day of the range' })
    from!: string;

    @ApiProperty({ type: String, format: 'date', description: 'Last route day of the range' })
    to!: string;

    @ApiProperty({ type: 'integer', description: 'Days of the trend that have their cutoff' })
    daysWithSnapshot!: number;

    @ApiProperty({ type: 'integer', description: 'Operating days of the range, up to today, without a cutoff: they are not in the totals' })
    daysWithoutSnapshot!: number;

    @ApiProperty({ type: KpiEvaluationDto, description: 'Status of the value under the rule of the indicator on the last day of the range (never after today); under the minimum sample it is not judged' })
    evaluation!: KpiEvaluationDto;

    @ApiProperty({ type: [CoverageTrendPointDto], description: 'One point per route day, oldest first. The totals add numerators and denominators, never average percentages' })
    trend!: CoverageTrendPointDto[];
}

export class CoverageReasonDto {
    @ApiProperty({ type: String, description: 'Stable code' })
    code!: string;

    @ApiProperty({ type: String, description: 'What it means, as it was frozen' })
    detail!: string;
}

@ApiExtraModels(CoverageReasonDto)
export class CoverageCaseDto {
    @ApiProperty({ type: String, format: 'date', description: 'Route day (YYYY-MM-DD)' })
    date!: string;

    @ApiProperty({ type: 'integer', description: 'ID of the frozen cutoff' })
    cutoffId!: number;

    @ApiProperty({ type: 'integer', description: 'Dispatch ID' })
    dispatchId!: number;

    @ApiProperty({ enum: COVERAGE_CASE_STATUSES, description: 'State at the cutoff' })
    status!: CoverageCaseStatus;

    @ApiProperty({ allOf: [{ $ref: getSchemaPath(CoverageReasonDto) }], nullable: true, description: 'Why an unrouted dispatch had no confirmed route: `without_batch`, `route_validation_failed`, `route_provisional`, `route_pending_review` or `not_in_confirmed_route`; null when it is not known or does not apply' })
    block!: CoverageReasonDto | null;

    @ApiProperty({ allOf: [{ $ref: getSchemaPath(CoverageReasonDto) }], nullable: true, description: 'Why an excluded dispatch is not in the denominator; null for the others' })
    exclusion!: CoverageReasonDto | null;

    @ApiProperty({ type: 'integer', nullable: true, description: 'Batch at the cutoff; null when it had none' })
    routeBatchId!: number | null;

    @ApiProperty({ type: 'integer', nullable: true, description: 'Version of that batch (of the confirmed route when covered); null with no batch' })
    routeVersion!: number | null;

    @ApiProperty({ type: String, format: 'date-time', nullable: true, description: 'Start of the delivery window at the cutoff; null when it had none' })
    windowStart!: string | null;

    @ApiProperty({ type: 'integer', nullable: true, description: 'Delivery zone at the cutoff; null when it had none' })
    zoneId!: number | null;

    @ApiProperty({ type: 'integer', nullable: true, description: 'Warehouse at the cutoff; null when it had none' })
    warehouseId!: number | null;

    @ApiProperty({ type: String, description: 'Path of the detail of the dispatch' })
    detailPath!: string;
}

export class FindAllCoverageCasesResponseDto extends PaginationResponseDto<CoverageCaseDto> {
    @ApiProperty({ type: [CoverageCaseDto] })
    declare data: CoverageCaseDto[];
}
