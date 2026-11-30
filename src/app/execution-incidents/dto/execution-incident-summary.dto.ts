import { ApiProperty } from '@nestjs/swagger';
import { CAUSAL_CLASSES, SEVERITIES, type CausalClass, type Severity } from '../domain/execution-incident-rate.js';

/** Kept apart from the report DTO so `GET /reports/quality` can reuse it without importing the quality DTOs back (no import cycle). */
const COUNT = (description: string) => ({ type: 'integer' as const, minimum: 0, description });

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

/** The summary plus the deliveries that left but have no start event (outside the cohort, nothing inferred). */
export class ExecutionIncidentsDetailDto extends ExecutionIncidentSummaryDto {
    @ApiProperty(COUNT('Deliveries of the period (by the end of their promise window) whose status says they left but have no start event. They are outside the cohort and nothing is inferred for them'))
    withoutStartEventCount!: number;
}
