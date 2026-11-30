import { KpiUnavailableReason, rateKpi, type QualityKpi } from '../../quality-kpis/domain/kpi.js';
import { paginate, type Page, type TableOrder } from '../../quality-kpis/domain/quality-tables.js';

/**
 * ST-385.2 (ES-385) — the rate of deliveries executed with an incident. Pure rules over the rows of the views
 * `dispatch_execution_starts` (denominator) and `dispatch_execution_incidents` (numerator and detail) of ST-385.1.
 *
 * The rate counts unique dispatches, never events: a dispatch with three incidents adds one to the numerator and three to the
 * event count. The cohort is the deliveries whose execution started in the period; an incident after the end of the period still
 * counts when its delivery started inside it.
 */
export const EXECUTION_INCIDENT_KPI_CODE = 'execution_incident_rate';
export const EXECUTION_INCIDENT_DATE_BASIS = 'execution_started_at';

export const CAUSAL_CLASSES = ['customer', 'dispatch', 'vehicle', 'product', 'other'] as const;
export type CausalClass = (typeof CAUSAL_CLASSES)[number];
export const SEVERITIES = ['low', 'high'] as const;
export type Severity = (typeof SEVERITIES)[number];

/** One delivery whose execution started (a row of `dispatch_execution_starts`). */
export interface ExecutionStartRow {
    dispatchId: number;
    /** Current status of the delivery (for the tables; the cohort never depends on it). */
    status: string;
    /** Its delivery window was changed at least once. */
    rescheduled: boolean;
}

/** One valid incident (a row of `dispatch_execution_incidents`). */
export interface ExecutionIncidentRow {
    dispatchIncidentId: string;
    dispatchId: number;
    occurredAt: Date;
    executionStartedAt: Date;
    reasonCode: string;
    causalClass: CausalClass;
    confirmedByVehicleFailure: boolean;
    severity: Severity;
    /** The reason consumed a delivery attempt: the incident is then also a failed attempt, which is not the same thing. */
    countsAsAttempt: boolean;
    reconstructed: boolean;
}

export interface CountsByKey<K extends string> {
    key: K;
    /** Valid incident events. */
    eventCount: number;
    /** Unique dispatches with at least one of them. */
    dispatchCount: number;
}

export interface ExecutionIncidentSummary {
    /** Unique deliveries that started their execution (the denominator). */
    startedDispatchCount: number;
    /** Unique deliveries with at least one valid incident (the numerator). */
    affectedDispatchCount: number;
    /** Valid incident events, before collapsing them by dispatch. Never part of the rate. */
    eventCount: number;
    /**
     * By cause and by severity. A dispatch whose incidents have different causes is in each of them, so the dispatch counts of a
     * breakdown can add up to more than `affectedDispatchCount`; that total is the only one to use for the rate.
     */
    byCause: CountsByKey<CausalClass>[];
    bySeverity: CountsByKey<Severity>[];
    /** The incident that also consumed an attempt (a failed attempt) against the one that did not. */
    countingAsAttempt: { eventCount: number; dispatchCount: number };
    notCountingAsAttempt: { eventCount: number; dispatchCount: number };
    /** Events rebuilt from the history with the catalog of the migration day, shown apart. */
    reconstructedEventCount: number;
    /** Events whose cause is `vehicle` because a valid mechanical breakdown is linked. */
    confirmedByVehicleFailureEventCount: number;
    /** Events whose cause is not confirmed (`other`). */
    unattributedEventCount: number;
}

function countBy<K extends string>(rows: ExecutionIncidentRow[], keys: readonly K[], keyOf: (row: ExecutionIncidentRow) => K): CountsByKey<K>[] {
    return keys.map((key) => {
        const matching = rows.filter((row) => keyOf(row) === key);
        return { key, eventCount: matching.length, dispatchCount: new Set(matching.map((row) => row.dispatchId)).size };
    });
}

function countWhere(rows: ExecutionIncidentRow[], predicate: (row: ExecutionIncidentRow) => boolean): { eventCount: number; dispatchCount: number } {
    const matching = rows.filter(predicate);
    return { eventCount: matching.length, dispatchCount: new Set(matching.map((row) => row.dispatchId)).size };
}

/**
 * Counts the starts once per dispatch and the incidents once per incident id. Only the incidents of a delivery of the cohort count:
 * one of a delivery that is not in it (outside the period or the zone) is left out, not added to the numerator.
 */
export function summarizeExecutionIncidents(starts: ExecutionStartRow[], incidents: ExecutionIncidentRow[]): ExecutionIncidentSummary {
    const cohort = new Set(starts.map((start) => start.dispatchId));
    const unique = new Map<string, ExecutionIncidentRow>();
    for (const incident of incidents) {
        if (cohort.has(incident.dispatchId) && !unique.has(incident.dispatchIncidentId)) unique.set(incident.dispatchIncidentId, incident);
    }
    const rows = [...unique.values()];
    return {
        startedDispatchCount: cohort.size,
        affectedDispatchCount: new Set(rows.map((row) => row.dispatchId)).size,
        eventCount: rows.length,
        byCause: countBy(rows, CAUSAL_CLASSES, (row) => row.causalClass),
        bySeverity: countBy(rows, SEVERITIES, (row) => row.severity),
        countingAsAttempt: countWhere(rows, (row) => row.countsAsAttempt),
        notCountingAsAttempt: countWhere(rows, (row) => !row.countsAsAttempt),
        reconstructedEventCount: rows.filter((row) => row.reconstructed).length,
        confirmedByVehicleFailureEventCount: rows.filter((row) => row.confirmedByVehicleFailure).length,
        unattributedEventCount: rows.filter((row) => row.causalClass === 'other').length,
    };
}

/**
 * Why the rate cannot be told, or `null` when it can. An empty cohort is N/D, as the story asks (not a made-up 0): when deliveries of
 * the period that should have a start have none, the cause is the missing start; otherwise nothing started.
 */
export function unavailableReason(startedDispatchCount: number, withoutStartEventCount: number): string | null {
    if (startedDispatchCount > 0) return null;
    return withoutStartEventCount > 0 ? KpiUnavailableReason.EXECUTION_START_NOT_RECORDED : KpiUnavailableReason.EMPTY_COHORT;
}

export function executionIncidentRateKpi(summary: ExecutionIncidentSummary, withoutStartEventCount: number): QualityKpi {
    return rateKpi({
        code: EXECUTION_INCIDENT_KPI_CODE,
        formula: 'unique dispatches with at least one valid incident during execution / unique dispatches whose execution started in the same cohort × 100',
        dateBasis: EXECUTION_INCIDENT_DATE_BASIS,
        numerator: summary.affectedDispatchCount,
        denominator: summary.startedDispatchCount,
        unavailableReason: unavailableReason(summary.startedDispatchCount, withoutStartEventCount),
    });
}

/** One row of the event detail. Ids, codes and times only: no customer, address, notes or evidence. */
export interface ExecutionIncidentItem {
    dispatchIncidentId: string;
    dispatchId: number;
    occurredAt: string;
    executionStartedAt: string;
    reasonCode: string;
    causalClass: CausalClass;
    confirmedByVehicleFailure: boolean;
    severity: Severity;
    countsAsAttempt: boolean;
    reconstructed: boolean;
}

/** The events, newest first by default; the incident id breaks ties so the order is stable. */
export function toIncidentItems(incidents: ExecutionIncidentRow[], order: TableOrder): ExecutionIncidentItem[] {
    const unique = new Map<string, ExecutionIncidentRow>();
    for (const incident of incidents) if (!unique.has(incident.dispatchIncidentId)) unique.set(incident.dispatchIncidentId, incident);
    const sign = order === 'asc' ? 1 : -1;
    return [...unique.values()]
        .sort((a, b) => sign * (a.occurredAt.getTime() - b.occurredAt.getTime() || (a.dispatchIncidentId < b.dispatchIncidentId ? -1 : a.dispatchIncidentId > b.dispatchIncidentId ? 1 : 0)))
        .map((row): ExecutionIncidentItem => ({
            dispatchIncidentId: row.dispatchIncidentId, dispatchId: row.dispatchId, occurredAt: row.occurredAt.toISOString(),
            executionStartedAt: row.executionStartedAt.toISOString(), reasonCode: row.reasonCode, causalClass: row.causalClass,
            confirmedByVehicleFailure: row.confirmedByVehicleFailure, severity: row.severity, countsAsAttempt: row.countsAsAttempt,
            reconstructed: row.reconstructed,
        }));
}

export function pageOfIncidents(incidents: ExecutionIncidentRow[], order: TableOrder, page: number, limit: number): Page<ExecutionIncidentItem> {
    return paginate(toIncidentItems(incidents, order), page, limit);
}
