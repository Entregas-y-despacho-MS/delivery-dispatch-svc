import type { KpiEvaluationDto } from '../../kpi-rules/dto/kpi-rules-response.dto.js';
import type { QualityKpi } from '../../quality-kpis/domain/kpi.js';
import type { Page, TableOrder } from '../../quality-kpis/domain/quality-tables.js';
import type { CausalClass, ExecutionIncidentItem, ExecutionIncidentSummary, Severity } from '../domain/execution-incident-rate.js';

/** What `ExecutionIncidentsService` answers (ST-385.2). The Swagger DTOs (`execution-incidents-response.dto.ts`) mirror it field by field. */
export interface ExecutionIncidentsFilters {
    /** First Bolivia day (YYYY-MM-DD), inclusive. */
    from: string;
    /** Last Bolivia day (YYYY-MM-DD), inclusive. */
    to: string;
    zoneId?: number;
    causalClass?: CausalClass;
    severity?: Severity;
    countsAsAttempt?: boolean;
}

export interface ExecutionIncidentsOptions {
    page?: number;
    limit?: number;
    order?: TableOrder;
    /** The moment of the query, to tell which Bolivia day is «today» (tests); the real clock when omitted. */
    now?: Date;
}

export interface ExecutionIncidentsReport {
    period: { from: string; to: string; timeZone: string };
    filters: { zoneId: number | null; causalClass: CausalClass | null; severity: Severity | null; countsAsAttempt: boolean | null };
    /** The rate: unique deliveries with an incident / unique deliveries that started, with its N/D cause when it cannot be told. */
    kpi: QualityKpi;
    /** Semantic status with the rule in force on the last day of the period. `null` when a filter narrows the numerator (the figure is then not the indicator). */
    evaluation: KpiEvaluationDto | null;
    /** Events and unique deliveries, in total and by cause and severity, kept apart: the event total is never the numerator of the rate. */
    summary: ExecutionIncidentSummary;
    /** Deliveries of the period that left (their status says so) but have no start event: outside the cohort, nothing inferred. */
    withoutStartEventCount: number;
    /** The valid incident events with the filters applied. No personal data and no evidence URL. */
    events: Page<ExecutionIncidentItem>;
    sources: string[];
}
