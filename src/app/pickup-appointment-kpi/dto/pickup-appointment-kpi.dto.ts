import { ApiExtraModels, ApiProperty, getSchemaPath } from '@nestjs/swagger';
import { KpiEvaluationDto } from '../../kpi-rules/dto/kpi-rules-response.dto.js';
import { PickupAppointmentCategory } from '../domain/appointment-cohort.js';

const COUNT = (what: string) => ({ type: 'integer' as const, minimum: 0, description: what });

export class PickupAppointmentCountsDto {
    @ApiProperty(COUNT('Expired and collected on or before the end of the accepted window: the numerator'))
    onTime!: number;

    @ApiProperty(COUNT('Expired and collected after the end of the accepted window: a breach'))
    late!: number;

    @ApiProperty(COUNT('Expired, not collected, and the pickup failed (incident or not delivered): a breach'))
    failed!: number;

    @ApiProperty(COUNT('Expired, not collected and still active: a breach by the agreed rule (no grace period)'))
    pendingOverdue!: number;

    @ApiProperty(COUNT('Cancelled after the window ended and never collected: a breach, the cancellation does not erase it'))
    cancelledAfterExpiry!: number;

    @ApiProperty(COUNT('Window not over yet at the moment of the query, even if collected early: outside the cohort'))
    notDue!: number;

    @ApiProperty(COUNT('Cancelled on or before the end of the window: excluded from the rate, counted apart'))
    cancelledBeforeExpiry!: number;

    @ApiProperty(COUNT('Expired and the status says it was collected, but the custody moment is missing: outside the rate (N/D), never guessed'))
    unknownTiming!: number;
}

export class PickupAppointmentItemDto {
    @ApiProperty({ type: 'integer', description: 'Dispatch ID of the supplier pickup' })
    dispatchId!: number;

    @ApiProperty({ type: String, nullable: true, description: 'Purchase order the pickup collects; null when the pickup has none' })
    purchaseOrderRef!: string | null;

    @ApiProperty({ type: String, nullable: true, description: 'Supplier ID, read from the most recent dispatch event that carries it; null when none does' })
    supplierId!: string | null;

    @ApiProperty({ type: String, nullable: true, description: 'Supplier name, read the same way; null when unknown' })
    supplierName!: string | null;

    @ApiProperty({ enum: PickupAppointmentCategory, description: 'The single category the appointment falls in' })
    category!: PickupAppointmentCategory;

    @ApiProperty({ type: String, description: 'Current status of the pickup' })
    status!: string;

    @ApiProperty({ type: String, format: 'date-time', description: 'Start of the accepted window that is measured' })
    windowStart!: string;

    @ApiProperty({ type: String, format: 'date-time', description: 'End of the accepted window that is measured: the deadline, and the moment the appointment is placed in the range by' })
    windowEnd!: string;

    @ApiProperty({ type: String, description: 'Where the measured window comes from: `scheduled`, `rescheduled` or `previous_window` (original window rebuilt from older logs)' })
    windowSource!: string;

    @ApiProperty({ type: 'integer', minimum: 1, description: 'How many windows the pickup was committed to; the history is kept and the measured one is shown here' })
    appointmentCount!: number;

    @ApiProperty({ type: Boolean, description: 'true when the window was changed AFTER it had expired: the expired window is still the one measured, so the change does not hide the miss' })
    replacedAfterExpiry!: boolean;

    @ApiProperty({ type: Boolean, description: 'true when part of the window history was rebuilt from older logs, not written when the appointment was made' })
    hasReconstructedVersions!: boolean;

    @ApiProperty({ type: String, format: 'date-time', nullable: true, description: 'Moment the carrier confirmed the collection (custody). The arrival at the warehouse and the inventory receipt are never used; null when not collected or unknown' })
    pickedUpAt!: string | null;

    @ApiProperty({ type: String, format: 'date-time', nullable: true, description: 'Moment of the cancellation, when the pickup was cancelled' })
    cancelledAt!: string | null;

    @ApiProperty({ type: 'integer', nullable: true, description: 'Minutes after the end of the window: until the collection for a late one, until the moment of the query for one still overdue; null otherwise' })
    delayMinutes!: number | null;
}

export class PickupAppointmentPageMetaDto {
    @ApiProperty({ type: 'integer', description: 'Current page' })
    page!: number;

    @ApiProperty({ type: 'integer', description: 'Appointments per page' })
    limit!: number;

    @ApiProperty({ type: 'integer', description: 'Appointments that match the detail filter' })
    total!: number;

    @ApiProperty({ type: 'integer', description: 'Total pages (0 when there is nothing to list)' })
    pages!: number;
}

export class PickupAppointmentPeriodDto {
    @ApiProperty({ type: String, format: 'date', description: 'First Bolivia day of the period, inclusive' })
    from!: string;

    @ApiProperty({ type: String, format: 'date', description: 'Last Bolivia day of the period, inclusive' })
    to!: string;
}

@ApiExtraModels(KpiEvaluationDto)
export class PickupAppointmentKpiDto {
    @ApiProperty({ type: String, example: 'pickup_appointment_compliance', description: 'Code of the indicator, the one its rule is stored under (KPI 6)' })
    kpiCode!: string;

    @ApiProperty({ type: String, description: 'The formula, in words' })
    formula!: string;

    @ApiProperty({ type: String, example: 'window_end', description: 'The date the appointments are placed in the period by: the end of the measured window' })
    dateBasis!: string;

    @ApiProperty({ type: PickupAppointmentPeriodDto, description: 'Period of the request' })
    period!: PickupAppointmentPeriodDto;

    @ApiProperty({ type: String, format: 'date-time', description: 'Moment the figure was computed. An appointment is expired when the end of its window is strictly before it' })
    asOf!: string;

    @ApiProperty({ type: 'number', format: 'double', nullable: true, description: 'Percentage of eligible appointments collected inside the accepted window, one decimal, and 100 only when every eligible appointment was on time (99.9 otherwise); null is N/D, never 0 (see `unavailableReason`)' })
    value!: number | null;

    @ApiProperty({ type: 'integer', description: 'Appointments collected inside the accepted window: the numerator' })
    numerator!: number;

    @ApiProperty({ type: 'integer', description: 'Eligible appointments, i.e. those whose deadline expired and were not excluded by a cancellation: the denominator' })
    denominator!: number;

    @ApiProperty({ type: 'integer', description: 'Sample behind the value (the same as the denominator)' })
    n!: number;

    @ApiProperty({ type: String, enum: ['empty_cohort', 'missing_pickup_timestamp'], nullable: true, description: 'Why the value is N/D: no eligible appointment (`empty_cohort`) or the only ones lack the collection moment (`missing_pickup_timestamp`); null when there is a value' })
    unavailableReason!: string | null;

    @ApiProperty({ type: PickupAppointmentCountsDto, description: 'Every appointment of the period in exactly one category; open and failed ones are never hidden behind the rate' })
    counts!: PickupAppointmentCountsDto;

    @ApiProperty({ type: Boolean, description: 'true when a supplier, warehouse, zone or status filter narrowed the cohort: a cut is not the indicator, so `evaluation` is null' })
    filtered!: boolean;

    @ApiProperty({ allOf: [{ $ref: getSchemaPath(KpiEvaluationDto) }], nullable: true, description: 'Semantic status against the rule in force on the last day of the period (today when the period is still running); null when the cohort was filtered' })
    evaluation!: KpiEvaluationDto | null;

    @ApiProperty({ type: 'integer', nullable: true, description: 'Version of the rule that produced the status; null with no rule or no evaluation' })
    ruleVersionId!: number | null;

    @ApiProperty({ type: PickupAppointmentItemDto, isArray: true, description: 'Page of the detail: breaches first (failed, pending overdue, cancelled after expiry, late), then the rest' })
    data!: PickupAppointmentItemDto[];

    @ApiProperty({ type: PickupAppointmentPageMetaDto, description: 'Paging of the detail' })
    meta!: PickupAppointmentPageMetaDto;
}
