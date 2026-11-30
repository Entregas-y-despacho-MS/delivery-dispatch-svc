import { ApiExtraModels, ApiProperty, getSchemaPath } from '@nestjs/swagger';
import { KpiEvaluationDto } from '../../kpi-rules/dto/kpi-rules-response.dto.js';
import { RmaCycleCategory } from '../domain/rma-cycle.js';

export class RmaUnresolvedSummaryDto {
    @ApiProperty({ type: 'integer', minimum: 0, description: 'Cases in this group' })
    count!: number;

    @ApiProperty({ type: 'integer', minimum: 0, description: 'Cases with a known approval, i.e. with an age' })
    measuredCount!: number;

    @ApiProperty({ type: 'number', format: 'double', nullable: true, description: 'Median age in days, from the approval to the moment of the query (to the cancellation for a cancelled one); null when no case has an age' })
    medianAgeDays!: number | null;

    @ApiProperty({ type: 'number', format: 'double', nullable: true, description: 'Age in days of the oldest case; null when no case has an age' })
    oldestAgeDays!: number | null;
}

export class RmaReceiptItemDto {
    @ApiProperty({ type: String, description: 'RMA identifier' })
    rmaId!: string;

    @ApiProperty({ enum: RmaCycleCategory, description: 'The single category the RMA falls in' })
    category!: RmaCycleCategory;

    @ApiProperty({ type: 'integer', nullable: true, description: 'Dispatch ID of the return pickup; null when the RMA has none (a receipt that matches no pickup)' })
    pickupDispatchId!: number | null;

    @ApiProperty({ type: String, nullable: true, description: 'Current status of the return pickup; null when there is none' })
    pickupStatus!: string | null;

    @ApiProperty({ type: String, format: 'date-time', nullable: true, description: 'Inventory\'s first approval: where the clock starts; null when the RMA was received without one' })
    approvedAt!: string | null;

    @ApiProperty({ type: String, format: 'date-time', nullable: true, description: 'First physical receipt in the warehouse, as first reported (a later correction does not move it). The driver\'s arrival is never used; null when not received' })
    receivedAt!: string | null;

    @ApiProperty({ type: String, nullable: true, description: 'Result of that first receipt (`complete`, `with_differences` or `rejected`); null when not received' })
    receivedResult!: string | null;

    @ApiProperty({ type: String, nullable: true, description: '`applied`, or `orphan` when the receipt could not be applied to a pickup; null when not received' })
    receivedStatus!: string | null;

    @ApiProperty({ type: Boolean, description: 'true when the receipt was corrected after its first report' })
    receiptCorrected!: boolean;

    @ApiProperty({ type: String, nullable: true, description: 'CRM case the RMA comes from; null when it came without a complaint or without correlation (reported, it does not invalidate the median)' })
    crmCaseId!: string | null;

    @ApiProperty({ type: String, format: 'date-time', nullable: true, description: 'Moment of the cancellation, when cancelled' })
    cancelledAt!: string | null;

    @ApiProperty({ type: String, nullable: true, description: 'Who cancelled it: `inventory` or `coordinator`; null when not cancelled' })
    cancellationSource!: string | null;

    @ApiProperty({ type: 'number', format: 'double', nullable: true, description: 'A received RMA: days from the approval to the receipt. Open, failed or cancelled: age in days. Null when it cannot be measured' })
    days!: number | null;
}

export class RmaReceiptPageMetaDto {
    @ApiProperty({ type: 'integer', description: 'Current page' })
    page!: number;

    @ApiProperty({ type: 'integer', description: 'RMA per page' })
    limit!: number;

    @ApiProperty({ type: 'integer', description: 'RMA that match the detail filter' })
    total!: number;

    @ApiProperty({ type: 'integer', description: 'Total pages (0 when there is nothing to list)' })
    pages!: number;
}

export class RmaReceiptPeriodDto {
    @ApiProperty({ type: String, format: 'date', description: 'First Bolivia day of the period, inclusive' })
    from!: string;

    @ApiProperty({ type: String, format: 'date', description: 'Last Bolivia day of the period, inclusive' })
    to!: string;
}

@ApiExtraModels(KpiEvaluationDto)
export class RmaReceiptKpiDto {
    @ApiProperty({ type: String, example: 'rma_receipt_median_days', description: 'Code of the indicator, the one its rule is stored under (KPI 7)' })
    kpiCode!: string;

    @ApiProperty({ type: String, description: 'The formula, in words' })
    formula!: string;

    @ApiProperty({ type: String, example: 'received_at_or_approved_at', description: 'The date the RMA are placed in the period by: the physical receipt for a received one, the approval for one not received yet' })
    dateBasis!: string;

    @ApiProperty({ type: RmaReceiptPeriodDto, description: 'Period of the request' })
    period!: RmaReceiptPeriodDto;

    @ApiProperty({ type: String, format: 'date-time', description: 'Moment the figure was computed; the age of the unresolved cases is measured up to it' })
    asOf!: string;

    @ApiProperty({ type: 'number', format: 'double', nullable: true, description: 'Median days between Inventory\'s approval and the physical receipt, of the RMA that were received, two decimals; null is N/D, never 0 (see `unavailableReason`)' })
    value!: number | null;

    @ApiProperty({ type: 'integer', description: 'Received RMA with a measurable clock: the sample of the median' })
    n!: number;

    @ApiProperty({ type: String, enum: ['empty_cohort', 'no_received_cases', 'missing_approval'], nullable: true, description: 'Why the value is N/D: nothing in the period (`empty_cohort`), nothing received yet (`no_received_cases`) or the received ones have no approval (`missing_approval`); null when there is a value' })
    unavailableReason!: string | null;

    @ApiProperty({ type: 'integer', description: 'RMA received with a measurable clock' })
    receivedCount!: number;

    @ApiProperty({ type: 'integer', description: 'RMA received whose approval is missing: no clock, left out of the median' })
    receivedWithoutApprovalCount!: number;

    @ApiProperty({ type: 'integer', description: 'RMA received before their approval: inconsistent, left out of the median' })
    inconsistentDatesCount!: number;

    @ApiProperty({ type: 'integer', description: 'RMA (any state) without a CRM correlation: reported, it does not invalidate the value' })
    withoutCrmCorrelationCount!: number;

    @ApiProperty({ type: RmaUnresolvedSummaryDto, description: 'Not received, not failed, not cancelled: quantity and age. Never hidden behind the median' })
    open!: RmaUnresolvedSummaryDto;

    @ApiProperty({ type: RmaUnresolvedSummaryDto, description: 'Not received and the return pickup failed: quantity and age' })
    failed!: RmaUnresolvedSummaryDto;

    @ApiProperty({ type: RmaUnresolvedSummaryDto, description: 'Not received and cancelled: quantity and age at the cancellation' })
    cancelled!: RmaUnresolvedSummaryDto;

    @ApiProperty({ type: Boolean, description: 'true when a warehouse, zone or status filter narrowed the cohort: a cut is not the indicator, so `evaluation` is null' })
    filtered!: boolean;

    @ApiProperty({ allOf: [{ $ref: getSchemaPath(KpiEvaluationDto) }], nullable: true, description: 'Semantic status against the rule in force on the last day of the period (today when the period is still running); null when the cohort was filtered' })
    evaluation!: KpiEvaluationDto | null;

    @ApiProperty({ type: 'integer', nullable: true, description: 'Version of the rule that produced the status; null with no rule or no evaluation' })
    ruleVersionId!: number | null;

    @ApiProperty({ type: RmaReceiptItemDto, isArray: true, description: 'Page of the detail, by category: failed, open, cancelled, received without approval, inconsistent dates and received last; inside each category the one with the most days first' })
    data!: RmaReceiptItemDto[];

    @ApiProperty({ type: RmaReceiptPageMetaDto, description: 'Paging of the detail' })
    meta!: RmaReceiptPageMetaDto;
}
