import { Injectable } from '@nestjs/common';
import { OPERATING_TIME_ZONE, todayInOperatingTimeZone } from '../../../modules/dispatch/dispatches/utils/operating-date.util.js';
import { KpiRulesService } from '../../kpi-rules/services/kpi-rules.service.js';
import { EXECUTION_INCIDENT_KPI_CODE, executionIncidentRateKpi, pageOfIncidents, summarizeExecutionIncidents } from '../domain/execution-incident-rate.js';
import type { ExecutionIncidentsFilters, ExecutionIncidentsOptions, ExecutionIncidentsReport } from '../dto/execution-incidents-report.js';
import { ExecutionIncidentsRepository } from '../repositories/execution-incidents.repository.js';

/**
 * ST-385.2 (ES-385, KPI 3 of Dashboard Calidad) — the rate of deliveries executed with an incident and its causal breakdown. It reads the
 * views of ST-385.1, hands the rows to the pure rules of `domain/` and judges the rate against the rule in force on the last day of the
 * period (the rule decides the status and its version travels with it), but never on a day that has not come yet: for a period that is still
 * running (its `to` is today or later) the rule of TODAY decides, so a rule scheduled for tomorrow does not judge a period that is not over.
 * Read-only: no table, no cache. Who may call it is decided by the controller.
 *
 * The cohort is placed by the start of the execution, so an incident after the end of the range still counts when its delivery started
 * inside it, and an incident of a delivery that started before the range does not.
 */
@Injectable()
export class ExecutionIncidentsService {
    constructor(
        private readonly repository: ExecutionIncidentsRepository,
        private readonly rules: KpiRulesService,
    ) {}

    async getReport(filters: ExecutionIncidentsFilters, options: ExecutionIncidentsOptions = {}): Promise<ExecutionIncidentsReport> {
        const [starts, incidents, withoutStartEventCount] = await Promise.all([
            this.repository.listStarts(filters),
            this.repository.listIncidents(filters),
            this.repository.countWithoutStartEvent(filters),
        ]);
        const summary = summarizeExecutionIncidents(starts, incidents);
        const kpi = executionIncidentRateKpi(summary, withoutStartEventCount);

        // A cause, severity or attempt filter narrows the numerator: that figure is a slice, not the indicator, so it is not judged against its target.
        const narrowed = filters.causalClass !== undefined || filters.severity !== undefined || filters.countsAsAttempt !== undefined;
        // The day is the last day of the period, capped at today in Bolivia (both are YYYY-MM-DD, so they compare as text).
        const today = todayInOperatingTimeZone(options.now);
        const evaluationDay = filters.to < today ? filters.to : today;
        const evaluation = narrowed
            ? null
            : await this.rules.evaluate(EXECUTION_INCIDENT_KPI_CODE, {
                date: evaluationDay, zoneId: filters.zoneId, value: kpi.value ?? undefined, sample: kpi.n, unavailableReason: kpi.reason ?? undefined,
            });

        return {
            period: { from: filters.from, to: filters.to, timeZone: OPERATING_TIME_ZONE },
            filters: { zoneId: filters.zoneId ?? null, causalClass: filters.causalClass ?? null, severity: filters.severity ?? null, countsAsAttempt: filters.countsAsAttempt ?? null },
            kpi,
            evaluation,
            summary,
            withoutStartEventCount,
            events: pageOfIncidents(incidents, options.order ?? 'desc', options.page ?? 1, options.limit ?? 10),
            sources: ['dispatches', 'dispatch_events', 'dispatch_incident_facts', 'vehicle_failure_events', 'kpi_rule_versions'],
        };
    }
}
