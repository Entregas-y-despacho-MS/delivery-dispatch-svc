import { Injectable } from '@nestjs/common';
import { todayInOperatingTimeZone } from '../../../modules/dispatch/dispatches/utils/operating-date.util.js';
import { KpiRulesService } from '../../kpi-rules/services/kpi-rules.service.js';
import { assertSlaRange } from '../../sla-report/domain/sla-date-range.js';
import { buildPickupAppointmentReport } from '../domain/pickup-appointment-report.js';
import type { PickupAppointmentKpiDto } from '../dto/pickup-appointment-kpi.dto.js';
import type { PickupAppointmentKpiParamsDto } from '../dto/pickup-appointment-kpi-params.dto.js';
import { PickupAppointmentKpiRepository } from '../repositories/pickup-appointment-kpi.repository.js';

export const PICKUP_APPOINTMENT_KPI_CODE = 'pickup_appointment_compliance';

const FORMULA = 'Appointments collected on or before the end of the accepted window / eligible appointments whose deadline expired x 100. Pending-overdue, failed, late and cancelled-after-expiry appointments count as breaches; future ones and those cancelled on or before the deadline are left out';

/**
 * ST-387.2 (ES-387, KPI 6) — compliance of supplier-pickup appointments. Its own cohort and its own clock: nothing of the RMA
 * receipt (KPI 7) is read here. Not cached: an open overdue appointment changes the figure every minute.
 */
@Injectable()
export class PickupAppointmentKpiService {
    constructor(
        private readonly repository: PickupAppointmentKpiRepository,
        private readonly rules: KpiRulesService,
    ) {}

    async getReport(params: PickupAppointmentKpiParamsDto, now: Date = new Date()): Promise<PickupAppointmentKpiDto> {
        assertSlaRange(params.from, params.to);
        const rows = await this.repository.findAppointments(params);
        const report = buildPickupAppointmentReport(rows, now, { category: params.category, page: params.page, limit: params.limit });
        const { metrics } = report;

        // A cut by supplier, warehouse, zone or status is not the indicator: it is shown, never judged against the rule.
        const filtered = params.supplierId !== undefined || params.warehouseId !== undefined || params.zoneId !== undefined || params.status !== undefined;
        const today = todayInOperatingTimeZone(now);
        const evaluation = filtered ? null : await this.rules.evaluate(PICKUP_APPOINTMENT_KPI_CODE, {
            // The rule of the last day of the period answers, so a rule created later does not repaint the past; a running period is judged today.
            date: params.to > today ? today : params.to,
            value: metrics.percentage ?? undefined,
            sample: metrics.n,
            unavailableReason: metrics.unavailableReason ?? undefined,
        });

        return {
            kpiCode: PICKUP_APPOINTMENT_KPI_CODE,
            formula: FORMULA,
            dateBasis: 'window_end',
            period: { from: params.from, to: params.to },
            asOf: now.toISOString(),
            value: metrics.percentage,
            numerator: metrics.numerator,
            denominator: metrics.denominator,
            n: metrics.n,
            unavailableReason: metrics.unavailableReason,
            counts: report.counts,
            filtered,
            evaluation,
            ruleVersionId: evaluation?.ruleVersionId ?? null,
            data: report.detail.items.map((row) => ({
                dispatchId: row.dispatchId,
                purchaseOrderRef: row.purchaseOrderRef,
                supplierId: row.supplierId,
                supplierName: row.supplierName,
                category: row.category,
                status: row.status,
                windowStart: row.windowStart.toISOString(),
                windowEnd: row.windowEnd.toISOString(),
                windowSource: row.windowSource,
                appointmentCount: row.appointmentCount,
                replacedAfterExpiry: row.replacedAfterExpiry,
                hasReconstructedVersions: row.hasReconstructedVersions,
                pickedUpAt: row.pickedUpAt?.toISOString() ?? null,
                cancelledAt: row.cancelledAt?.toISOString() ?? null,
                delayMinutes: row.delayMinutes,
            })),
            meta: { page: params.page, limit: params.limit, total: report.detail.total, pages: Math.ceil(report.detail.total / params.limit) },
        };
    }
}
