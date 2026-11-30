import { ApiExtraModels, ApiProperty, getSchemaPath } from '@nestjs/swagger';
import { OtdCaseOutcome } from '../domain/otd-series.js';
import { AppliedFiltersDto } from './otd-report.dto.js';

export class OtdCasePromiseDto {
    @ApiProperty({ type: String, format: 'date-time', description: 'Start of the promised window that is measured' })
    windowStart!: string;

    @ApiProperty({ type: String, format: 'date-time', description: 'End of the promised window that is measured: the date the delivery is placed in the range by' })
    windowEnd!: string;

    @ApiProperty({ type: String, example: 'approval', description: 'The operation that made this promise: `approval`, `coordinator_reschedule`, `customer_reschedule`, `system_reschedule`, `route_shift` (the hour moved because another customer entered the route) or `previous_window` (original promise rebuilt from older logs)' })
    source!: string;

    @ApiProperty({ type: String, nullable: true, example: 'customer', description: 'Who asked for the change that made this promise: `customer`, `coordinator` or `system`; null when it is not known or it is the original approval' })
    requestedBy!: string | null;

    @ApiProperty({ type: 'integer', minimum: 1, example: 2, description: 'How many promises the customer was given for this delivery (the history is kept: this one is the one that is measured)' })
    promiseCount!: number;

    @ApiProperty({ type: Boolean, description: 'true when a later change moved the window AFTER this promise expired: the expired promise is still the one measured, so the change does not hide the miss' })
    replacedAfterExpiry!: boolean;

    @ApiProperty({ type: Boolean, description: 'true when the history of this delivery was rebuilt from older logs, not written when the promise was made' })
    reconstructed!: boolean;
}

export class OtdCaseCancellationDto {
    @ApiProperty({ type: String, format: 'date-time', description: 'Moment of the cancellation' })
    cancelledAt!: string;

    @ApiProperty({ type: String, example: 'coordinator_cancellation', description: '`coordinator_cancellation` or `order_cancellation` (the order system cancelled the order)' })
    source!: string;

    @ApiProperty({ type: String, nullable: true, description: 'Who asked for it; null: a cancellation does not record it today' })
    requestedBy!: string | null;
}

@ApiExtraModels(OtdCaseCancellationDto)
export class OtdCaseDto {
    @ApiProperty({ type: 'integer', minimum: 1, example: 1024, description: 'Dispatch ID. `GET /dispatches/{dispatchId}/detail` opens its 360° view for the same roles (coordinator and supervisor), so every case of this list can be linked' })
    dispatchId!: number;

    @ApiProperty({ type: String, nullable: true, example: 'DSP-2026-00042', description: 'Tracking code of the dispatch; null if it has none yet' })
    trackingCode!: string | null;

    @ApiProperty({ enum: OtdCaseOutcome, description: 'What became of the promise. `excluded_by_cancellation` only when it was asked for: those are out of the rate' })
    outcome!: OtdCaseOutcome;

    @ApiProperty({ type: String, example: 'delivered', description: 'Current status of the dispatch' })
    status!: string;

    @ApiProperty({ type: OtdCasePromiseDto, description: 'The promise that is measured' })
    promise!: OtdCasePromiseDto;

    @ApiProperty({ type: String, enum: ['morning', 'afternoon'], example: 'morning', description: 'Shift of the promise: `morning` when it starts before 12:00 Bolivia time, else `afternoon`' })
    shift!: string;

    @ApiProperty({ type: String, format: 'date-time', nullable: true, description: 'Closing time of the dispatch (the moment it was delivered, failed, returned or cancelled); null while it is open' })
    closedAt!: string | null;

    @ApiProperty({ type: 'integer', nullable: true, minimum: 0, example: 95, description: 'Whole minutes past the end of the promise: until now for an open overdue case, until the delivery for a late one. null for the others, and for a late one with no closing time or closed before its window ended (delivered before it opened)' })
    minutesOverdue!: number | null;

    @ApiProperty({ type: 'integer', nullable: true, example: 3, description: 'Delivery zone ID; null if it has none' })
    zoneId!: number | null;

    @ApiProperty({ type: String, nullable: true, example: 'Zona Sur', description: 'Delivery zone name; null if it has none' })
    zoneName!: string | null;

    @ApiProperty({ type: 'integer', nullable: true, example: 1, description: 'Service level ID; null if it has none' })
    serviceLevelId!: number | null;

    @ApiProperty({ type: String, nullable: true, example: 'express', description: 'Service level name; null if it has none' })
    serviceLevelName!: string | null;

    @ApiProperty({ nullable: true, allOf: [{ $ref: getSchemaPath(OtdCaseCancellationDto) }], description: 'The cancellation of the delivery, when there is one: when, by which operation and who asked. Only the deliveries cancelled before the end of their promise are out of the rate; a later cancellation stays in the cohort as `closed_undelivered`' })
    cancellation!: OtdCaseCancellationDto | null;
}

export class OtdCasesMetaDto {
    @ApiProperty({ type: 'integer', example: 1, description: 'Current page number' })
    page!: number;

    @ApiProperty({ type: 'integer', example: 10, description: 'Cases per page' })
    limit!: number;

    @ApiProperty({ type: 'integer', example: 3, description: 'Total number of pages (0 when there are no cases)' })
    pages!: number;

    @ApiProperty({ type: 'integer', example: 42, description: 'Total number of cases that match the filters' })
    total!: number;
}

export class OtdCasesDto {
    @ApiProperty({ type: String, format: 'date', example: '2026-11-01', description: 'First Bolivia day of the range, inclusive' })
    from!: string;

    @ApiProperty({ type: String, format: 'date', example: '2026-11-30', description: 'Last Bolivia day of the range, inclusive' })
    to!: string;

    @ApiProperty({ enum: OtdCaseOutcome, nullable: true, description: 'The outcome filter that was applied; null when the whole cohort is listed' })
    outcome!: OtdCaseOutcome | null;

    @ApiProperty({ type: String, example: 'otd-promise-v1', description: 'Version of the rule that produced the cohort' })
    ruleVersion!: string;

    @ApiProperty({ type: String, example: 'promise_window_end', description: 'The date each case is placed in the range by: the end of its measured promise' })
    dateBasis!: string;

    @ApiProperty({ type: String, example: 'America/La_Paz', description: 'Time zone of the days' })
    timeZone!: string;

    @ApiProperty({ type: String, format: 'date-time', description: 'The moment the query ran: a promise counts as expired when it ended before it' })
    asOf!: string;

    @ApiProperty({ type: AppliedFiltersDto, description: 'The filters this answer was computed with' })
    filters!: AppliedFiltersDto;

    @ApiProperty({ type: [OtdCaseDto], description: 'The cases of the page, the oldest expired promise first. They are the same deliveries the rate counts, so the total of an outcome is the figure of `GET /reports/otd`' })
    data!: OtdCaseDto[];

    @ApiProperty({ type: OtdCasesMetaDto, description: 'Pagination metadata' })
    meta!: OtdCasesMetaDto;
}
