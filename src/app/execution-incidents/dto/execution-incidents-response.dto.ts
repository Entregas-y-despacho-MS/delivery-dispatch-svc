import { ApiExtraModels, ApiProperty, getSchemaPath } from '@nestjs/swagger';
import { KpiEvaluationDto } from '../../kpi-rules/dto/kpi-rules-response.dto.js';
import { QualityKpiDto, QualityPageMetaDto, QualityPeriodDto } from '../../quality-kpis/dto/quality-kpis-response.dto.js';
import { CAUSAL_CLASSES, SEVERITIES, type CausalClass, type Severity } from '../domain/execution-incident-rate.js';

const COUNT = (description: string) => ({ type: 'integer' as const, minimum: 0, description });

export class ExecutionIncidentsAppliedFiltersDto {
    @ApiProperty({ type: 'integer', nullable: true, description: 'Zone filter applied; null when none' })
    zoneId!: number | null;

    @ApiProperty({ enum: CAUSAL_CLASSES, nullable: true, description: 'Cause filter applied; null when none' })
    causalClass!: CausalClass | null;

    @ApiProperty({ enum: SEVERITIES, nullable: true, description: 'Severity filter applied; null when none' })
    severity!: Severity | null;

    @ApiProperty({ type: Boolean, nullable: true, description: 'Attempt filter applied (`true` only incidents that also consumed an attempt); null when none' })
    countsAsAttempt!: boolean | null;
}

export class ExecutionIncidentCountDto {
    @ApiProperty(COUNT('Valid incident events'))
    eventCount!: number;

    @ApiProperty(COUNT('Unique deliveries with at least one of them'))
    dispatchCount!: number;
}

export class ExecutionIncidentCauseCountDto extends ExecutionIncidentCountDto {
    @ApiProperty({ enum: CAUSAL_CLASSES, description: '`customer`, `dispatch`, `vehicle` (only with a valid mechanical breakdown linked), `product` or `other` (cause not confirmed)' })
    key!: CausalClass;
}

export class ExecutionIncidentSeverityCountDto extends ExecutionIncidentCountDto {
    @ApiProperty({ enum: SEVERITIES, description: 'Severity of the reason when the incident happened' })
    key!: Severity;
}

export class ExecutionIncidentSummaryDto {
    @ApiProperty(COUNT('Unique deliveries that started their execution in the period (the denominator)'))
    startedDispatchCount!: number;

    @ApiProperty(COUNT('Unique deliveries with at least one valid incident (the numerator of the rate)'))
    affectedDispatchCount!: number;

    @ApiProperty(COUNT('Valid incident events. A delivery with three events adds 1 to the rate and 3 here; this total is never the numerator'))
    eventCount!: number;

    @ApiProperty({ type: ExecutionIncidentCauseCountDto, isArray: true, description: 'Events and deliveries by cause, always the five causes in this order: customer, dispatch, vehicle, product, other. A delivery whose incidents have different causes is in each one, so the delivery counts can add up to more than `affectedDispatchCount`, which is the only total to use for the rate' })
    byCause!: ExecutionIncidentCauseCountDto[];

    @ApiProperty({ type: ExecutionIncidentSeverityCountDto, isArray: true, description: 'Events and deliveries by severity (`low`, `high`); the same delivery can be in both' })
    bySeverity!: ExecutionIncidentSeverityCountDto[];

    @ApiProperty({ type: ExecutionIncidentCountDto, description: 'Incidents whose reason also consumed a delivery attempt (a failed attempt)' })
    countingAsAttempt!: ExecutionIncidentCountDto;

    @ApiProperty({ type: ExecutionIncidentCountDto, description: 'Incidents whose reason did not consume an attempt: an incident is not always a failed attempt' })
    notCountingAsAttempt!: ExecutionIncidentCountDto;

    @ApiProperty(COUNT('Events rebuilt from the history with the catalog of the day of the migration, already included in the rate'))
    reconstructedEventCount!: number;

    @ApiProperty(COUNT('Events whose cause is `vehicle` because a valid mechanical breakdown is linked. The breakdown confirms the cause; it adds no event'))
    confirmedByVehicleFailureEventCount!: number;

    @ApiProperty(COUNT('Events whose cause is not confirmed (`other`)'))
    unattributedEventCount!: number;
}

export class ExecutionIncidentItemDto {
    @ApiProperty({ type: String, format: 'uuid', description: 'Incident id (the same identity as its source: one event per incident)' })
    dispatchIncidentId!: string;

    @ApiProperty({ type: 'integer', description: 'Delivery the incident happened to' })
    dispatchId!: number;

    @ApiProperty({ type: String, format: 'date-time', description: 'Instant of the incident' })
    occurredAt!: string;

    @ApiProperty({ type: String, format: 'date-time', description: 'First time the delivery went in transit' })
    executionStartedAt!: string;

    @ApiProperty({ type: String, description: 'Code of the reason as the catalog had it when the incident happened' })
    reasonCode!: string;

    @ApiProperty({ enum: CAUSAL_CLASSES, description: 'Cause in force: `vehicle` when a valid mechanical breakdown is linked, else the one frozen with the incident' })
    causalClass!: CausalClass;

    @ApiProperty({ type: Boolean, description: 'The cause is `vehicle` because a valid mechanical breakdown is linked' })
    confirmedByVehicleFailure!: boolean;

    @ApiProperty({ enum: SEVERITIES, description: 'Severity of the reason when the incident happened' })
    severity!: Severity;

    @ApiProperty({ type: Boolean, description: 'The reason also consumed a delivery attempt (a failed attempt)' })
    countsAsAttempt!: boolean;

    @ApiProperty({ type: Boolean, description: 'Rebuilt from the history with the catalog of the day of the migration' })
    reconstructed!: boolean;
}

export class ExecutionIncidentsPageDto {
    @ApiProperty({ type: ExecutionIncidentItemDto, isArray: true, description: 'Incident events of this page, with the filters applied. No customer, address, notes or evidence URL' })
    data!: ExecutionIncidentItemDto[];

    @ApiProperty({ type: QualityPageMetaDto, description: 'Pagination metadata' })
    meta!: QualityPageMetaDto;
}

@ApiExtraModels(KpiEvaluationDto)
export class ExecutionIncidentsReportDto {
    @ApiProperty({ type: QualityPeriodDto, description: 'Range the cohort is read in' })
    period!: QualityPeriodDto;

    @ApiProperty({ type: ExecutionIncidentsAppliedFiltersDto, description: 'The filters that were applied' })
    filters!: ExecutionIncidentsAppliedFiltersDto;

    @ApiProperty({ type: QualityKpiDto, description: 'Unique deliveries with at least one valid incident during execution / unique deliveries whose execution started in the period × 100. N/D (`available: false`) with `empty_cohort` when nothing started, or `execution_start_not_recorded` when nothing started but deliveries of the period lack their start event; a cohort with deliveries and no incident is a real 0' })
    kpi!: QualityKpiDto;

    @ApiProperty({ allOf: [{ $ref: getSchemaPath(KpiEvaluationDto) }], nullable: true, description: 'Semantic status with the rule in force on the last day of the period (`ruleVersionId` travels with it). null when the cause, severity or attempt filter narrows the numerator: that figure is a slice, not the indicator' })
    evaluation!: KpiEvaluationDto | null;

    @ApiProperty({ type: ExecutionIncidentSummaryDto, description: 'Events and unique deliveries, in total and by cause and severity, kept apart from the rate' })
    summary!: ExecutionIncidentSummaryDto;

    @ApiProperty(COUNT('Deliveries of the period (by the end of their promise window) whose status says they left but have no start event. They are outside the cohort and nothing is inferred for them'))
    withoutStartEventCount!: number;

    @ApiProperty({ type: ExecutionIncidentsPageDto, description: 'The valid incident events, apart from the deliveries' })
    events!: ExecutionIncidentsPageDto;

    @ApiProperty({ type: String, isArray: true, description: 'Tables the figures come from' })
    sources!: string[];
}
