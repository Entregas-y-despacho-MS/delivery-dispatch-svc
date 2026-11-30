import { Injectable } from '@nestjs/common';
import { todayInOperatingTimeZone } from '../../../modules/dispatch/dispatches/utils/operating-date.util.js';
import { KpiRulesService } from '../../kpi-rules/services/kpi-rules.service.js';
import { assertSlaRange } from '../../sla-report/domain/sla-date-range.js';
import { buildRmaReceiptReport } from '../domain/rma-receipt-report.js';
import type { RmaReceiptKpiDto } from '../dto/rma-receipt-kpi.dto.js';
import type { RmaReceiptKpiParamsDto } from '../dto/rma-receipt-kpi-params.dto.js';
import { RmaReceiptKpiRepository } from '../repositories/rma-receipt-kpi.repository.js';

export const RMA_RECEIPT_KPI_CODE = 'rma_receipt_median_days';

const FORMULA = "Median of the days between Inventory's approval (approvedAt) and the physical receipt in the warehouse (receivedAt) of the RMA that were received. Open, failed and cancelled RMA are never part of the median: they are reported beside it with their quantity and age";

/**
 * ST-387.2 (ES-387, KPI 7) — median days from approval to physical receipt of an RMA. Its own cohort and its own clock: nothing of the
 * supplier-pickup appointments (KPI 6) is read here, and the driver's arrival is never the receipt. Not cached: the age of the open
 * cases changes every minute.
 */
@Injectable()
export class RmaReceiptKpiService {
    constructor(
        private readonly repository: RmaReceiptKpiRepository,
        private readonly rules: KpiRulesService,
    ) {}

    async getReport(params: RmaReceiptKpiParamsDto, now: Date = new Date()): Promise<RmaReceiptKpiDto> {
        assertSlaRange(params.from, params.to);
        const rows = await this.repository.findCycles(params);
        const report = buildRmaReceiptReport(rows, now, { category: params.category, page: params.page, limit: params.limit });
        const { metrics } = report;

        // A cut by warehouse, zone or status is not the indicator: it is shown, never judged against the rule.
        const filtered = params.warehouseId !== undefined || params.zoneId !== undefined || params.status !== undefined;
        const today = todayInOperatingTimeZone(now);
        const evaluation = filtered ? null : await this.rules.evaluate(RMA_RECEIPT_KPI_CODE, {
            // The rule of the last day of the period answers, so a rule created later does not repaint the past; a running period is judged today.
            date: params.to > today ? today : params.to,
            value: metrics.medianDays ?? undefined,
            sample: metrics.n,
            unavailableReason: metrics.unavailableReason ?? undefined,
        });

        return {
            kpiCode: RMA_RECEIPT_KPI_CODE,
            formula: FORMULA,
            dateBasis: 'received_at_or_approved_at',
            period: { from: params.from, to: params.to },
            asOf: now.toISOString(),
            value: metrics.medianDays,
            n: metrics.n,
            unavailableReason: metrics.unavailableReason,
            receivedCount: metrics.receivedCount,
            receivedWithoutApprovalCount: metrics.receivedWithoutApprovalCount,
            inconsistentDatesCount: metrics.inconsistentDatesCount,
            withoutCrmCorrelationCount: metrics.withoutCrmCorrelationCount,
            open: metrics.open,
            failed: metrics.failed,
            cancelled: metrics.cancelled,
            filtered,
            evaluation,
            ruleVersionId: evaluation?.ruleVersionId ?? null,
            data: report.detail.items.map((row) => ({
                rmaId: row.rmaId,
                category: row.category,
                pickupDispatchId: row.pickupDispatchId,
                pickupStatus: row.pickupStatus,
                approvedAt: row.approvedAt?.toISOString() ?? null,
                receivedAt: row.receivedAt?.toISOString() ?? null,
                receivedResult: row.receivedResult,
                receivedStatus: row.receivedStatus,
                receiptCorrected: row.receiptCorrected,
                crmCaseId: row.crmCaseId,
                cancelledAt: row.cancelledAt?.toISOString() ?? null,
                cancellationSource: row.cancellationSource,
                days: row.days,
            })),
            meta: { page: params.page, limit: params.limit, total: report.detail.total, pages: Math.ceil(report.detail.total / params.limit) },
        };
    }
}
