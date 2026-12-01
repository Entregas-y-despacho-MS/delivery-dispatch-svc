import { Injectable } from '@nestjs/common';
import { todayInOperatingTimeZone } from '../../../modules/dispatch/dispatches/utils/operating-date.util.js';
import { KpiRulesService } from '../../kpi-rules/services/kpi-rules.service.js';
import { assertSlaRange } from '../../sla-report/domain/sla-date-range.js';
import { OtdBasis } from '../domain/otd-basis.js';
import { buildOtdReport, buildPromiseOtdReport, type OtdReportBody } from '../domain/otd-metrics.js';
import { OtdNdReason } from '../domain/promise-otd-rule.js';
import type { DeliveryPromiseFilters } from '../repositories/delivery-promise.sql.js';
import { OtdRepository } from '../repositories/otd.repository.js';
import { FirstAttemptService } from './first-attempt.service.js';
import type { OtdReportDto } from '../dto/otd-report.dto.js';

/** Indicator of ES-388 that the OTD by cohort of measured promise is (`kpis.code`, migration 039). */
export const OTD_KPI_CODE = 'delivery_promise_compliance';

/**
 * ST-301.1 — the OTD of the dashboard «Resumen operativo y nivel de servicio». It is a different rate from the
 * punctuality of ES-54 (`/reports/sla`), which is left untouched: each answer says which `basis` it was measured on.
 * Nothing is cached: the open overdue dispatches change every minute, and a cached figure would hide them.
 */
@Injectable()
export class OtdReportService {
    constructor(
        private readonly repository: OtdRepository,
        private readonly firstAttempts: FirstAttemptService,
        private readonly rules: KpiRulesService,
    ) {}

    /**
     * The OTD by cohort of measured promise (ST-383.2): delivered inside the promised window / deliveries whose promise
     * (the one measured from the history of ST-383.1) expired in the range, open ones included. N/D with its cause when the
     * cohort is empty or part of it has no history.
     */
    async getPromiseOtd(filters: DeliveryPromiseFilters, now: Date = new Date()): Promise<OtdReportDto> {
        assertSlaRange(filters.from, filters.to);
        const [counts, firstAttempt] = await Promise.all([this.repository.countPromiseCohort(filters, now), this.firstAttempts.getFirstAttempt(filters)]);
        return await this.judged(buildPromiseOtdReport(filters, counts, now, firstAttempt), filters, now);
    }

    /**
     * The historic punctuality of the completed deliveries by closing time (`deliveredAt`): the ES-54 indicator as its own
     * query, with its own denominator (the delivered ones), never mixed with the OTD by cohort.
     */
    async getDeliveredAtOtd(filters: DeliveryPromiseFilters, now: Date = new Date()): Promise<OtdReportDto> {
        assertSlaRange(filters.from, filters.to);
        const [counts, firstAttempt] = await Promise.all([this.repository.countDeliveredAt(filters, now), this.firstAttempts.getFirstAttempt(filters)]);
        // The punctuality of ES-54 is another rate: it has no rule of ES-388, so it is shown without a verdict.
        return { ...buildOtdReport(OtdBasis.DELIVERED_AT, filters, counts, now, firstAttempt), kpiCode: null, filtered: false, evaluation: null, ruleVersionId: null };
    }

    /** Either rate, as the `basis` of the request says; the OTD by cohort of promise when it does not say. */
    async getOtd(filters: DeliveryPromiseFilters, basis: OtdBasis = OtdBasis.PROMISE, now: Date = new Date()): Promise<OtdReportDto> {
        return basis === OtdBasis.DELIVERED_AT ? await this.getDeliveredAtOtd(filters, now) : await this.getPromiseOtd(filters, now);
    }

    /**
     * Judges the figure against the rule in force (ST-388.2 c). The day is the last one of the range, capped at today in Bolivia, so a
     * rule created later never repaints a past period. A service-level or status filter narrows the cohort: that is a cut, not the
     * indicator, so it is shown and not judged; a zone filter is not a cut, it asks for the rule of that zone. An empty cohort is
     * «Sin datos» (no cases), while a history that cannot be rebuilt is N/D with its cause.
     */
    private async judged(report: OtdReportBody, filters: DeliveryPromiseFilters, now: Date): Promise<OtdReportDto> {
        const filtered = filters.serviceLevelId !== undefined || filters.status !== undefined;
        const today = todayInOperatingTimeZone(now);
        const unavailableReason = report.nd !== null && report.nd.reason !== OtdNdReason.NO_VALID_COHORT ? report.nd.reason : undefined;
        const evaluation = filtered ? null : await this.rules.evaluate(OTD_KPI_CODE, {
            date: filters.to < today ? filters.to : today,
            zoneId: filters.zoneId,
            value: report.metrics.percentage ?? undefined,
            sample: report.metrics.n,
            unavailableReason,
        });
        return { ...report, kpiCode: OTD_KPI_CODE, filtered, evaluation, ruleVersionId: evaluation?.ruleVersionId ?? null };
    }
}
