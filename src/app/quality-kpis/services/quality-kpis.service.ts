import { Injectable } from '@nestjs/common';
import { OPERATING_TIME_ZONE } from '../../../modules/dispatch/dispatches/utils/operating-date.util.js';
import type { DeliveryPromiseFilters } from '../../delivery-promise/repositories/delivery-promise.sql.js';
import { executionIncidentRateKpi, summarizeExecutionIncidents } from '../../execution-incidents/domain/execution-incident-rate.js';
import { ExecutionIncidentsRepository } from '../../execution-incidents/repositories/execution-incidents.repository.js';
import { complaintRateKpi, investigationTimeKpi, ratingKpi, responseRateKpi, summarizeComplaints } from '../domain/case-quality.js';
import { rescheduleRateKpi, summarizeReschedules, type RescheduleRow } from '../domain/reschedule-quality.js';
import { QualityRepository, type PromiseCohortRow } from '../repositories/quality.repository.js';
import { paginate, sortById, toCaseItems, type QualityDispatchItem } from '../domain/quality-tables.js';
import type { QualityKpisFilters, QualityKpisOptions, QualityKpisReport } from '../dto/quality-kpis-report.js';

/** The dispatches that had at least one reschedule that changed their window. */
function rescheduledIds(rows: PromiseCohortRow[]): Set<number> {
    return new Set(rows.filter((row) => row.windowChanged === true).map((row) => row.dispatchId));
}

/**
 * ST-300.1 (ES-300, Dashboard 4) — quality indicators of the delivery: incidents, reschedules, claims, investigation time and rating. It reads
 * the facts, hands them to the pure rules of `domain/` and returns each indicator with its formula, numerator, denominator, `n` and, when it
 * cannot be told, its N/D cause. Read-only: no table, no cache. Who may call it, and whether the caller may read the global rating
 * (`ratingsAuthorized`), is decided by the layer above (`GET /reports/quality`, ST-300.2).
 *
 * Since ST-385.2 the incident rate is the one of `GET /reports/execution-incidents`: unique deliveries with a valid incident over unique
 * deliveries whose execution started in the period (it no longer divides by attempts). Two cohorts, each labelled in its `dateBasis`:
 * incidents are placed by the start of the execution, reschedules by the end of the promise window (as ST-301.3 does); claims and
 * ratings by the closing of the delivery.
 */
@Injectable()
export class QualityKpisService {
    constructor(
        private readonly executions: ExecutionIncidentsRepository,
        private readonly quality: QualityRepository,
    ) {}

    async getQualityKpis(filters: QualityKpisFilters, options: QualityKpisOptions): Promise<QualityKpisReport> {
        const now = options.now ?? new Date();
        const base: DeliveryPromiseFilters = { from: filters.from, to: filters.to, zoneId: filters.zoneId, status: filters.status };
        const execution = {
            from: filters.from, to: filters.to, zoneId: filters.zoneId, status: filters.status, rescheduled: filters.rescheduled,
            incidentReasonId: filters.incidentReasonId,
        };

        const [cohortRows, deliveredRows, starts, incidents, withoutStartEventCount] = await Promise.all([
            this.quality.listPromiseCohort(base),
            this.quality.listDeliveredCohort(base),
            this.executions.listStarts(execution),
            this.executions.listIncidents(execution),
            this.executions.countWithoutStartEvent(execution),
        ]);

        // «Reprogramación» filter: by whether the window of the dispatch was ever changed, the same on every indicator.
        const rescheduled = rescheduledIds(cohortRows);
        const keep = (dispatchId: number, wasRescheduled: boolean) => filters.rescheduled === undefined || filters.rescheduled === wasRescheduled;
        const cohort = cohortRows.filter((row) => keep(row.dispatchId, rescheduled.has(row.dispatchId)));
        const delivered = deliveredRows.filter((row) => keep(row.dispatchId, row.rescheduled));
        const deliveredIds = delivered.map((row) => row.dispatchId);

        const eligibleIds = new Set(cohort.filter((row) => !row.cancelled).map((row) => row.dispatchId));
        const rescheduleRows: RescheduleRow[] = cohort
            .filter((row) => row.windowChanged !== null && eligibleIds.has(row.dispatchId))
            .map((row) => ({ dispatchId: row.dispatchId, windowChanged: row.windowChanged === true }));

        // The global rating is not even read unless the caller may see it.
        const [allCases, scores] = await Promise.all([
            this.quality.listComplaintCases(deliveredIds),
            options.ratingsAuthorized ? this.quality.listRatingScores(deliveredIds) : Promise.resolve(null),
        ]);

        // «Motivo» of the complaint narrows the cases (the numerator); the delivered dispatches stay the denominator.
        const reasonCode = filters.reasonCode?.trim().toLowerCase();
        const cases = reasonCode ? allCases.filter((row) => row.reasonCode.toLowerCase() === reasonCode) : allCases;

        const executionSummary = summarizeExecutionIncidents(starts, incidents);
        const rescheduleQuality = summarizeReschedules(rescheduleRows);
        const complaintQuality = summarizeComplaints(cases, now);

        const page = options.page ?? 1;
        const limit = options.limit ?? 10;
        const order = options.order ?? 'desc';
        const eventsByDispatch = new Map<number, number>();
        const seenIncidents = new Set<string>();
        for (const incident of incidents) {
            if (seenIncidents.has(incident.dispatchIncidentId)) continue;
            seenIncidents.add(incident.dispatchIncidentId);
            eventsByDispatch.set(incident.dispatchId, (eventsByDispatch.get(incident.dispatchId) ?? 0) + 1);
        }
        const dispatchItems: QualityDispatchItem[] = starts.map((start) => ({
            dispatchId: start.dispatchId, status: start.status, incidentEventCount: eventsByDispatch.get(start.dispatchId) ?? 0,
            withIncident: eventsByDispatch.has(start.dispatchId), rescheduled: start.rescheduled,
        }));

        return {
            period: { from: filters.from, to: filters.to, timeZone: OPERATING_TIME_ZONE },
            filters: {
                zoneId: filters.zoneId ?? null, status: filters.status ?? null,
                incidentReasonId: filters.incidentReasonId ?? null, reasonCode: filters.reasonCode?.trim() || null, rescheduled: filters.rescheduled ?? null,
            },
            kpis: {
                incidentRate: executionIncidentRateKpi(executionSummary, withoutStartEventCount),
                rescheduleRate: rescheduleRateKpi(rescheduleQuality, eligibleIds.size),
                complaintRate: complaintRateKpi(complaintQuality, deliveredIds.length),
                investigationTime: investigationTimeKpi(complaintQuality),
                ratingAverage: ratingKpi(scores),
                responseRate: responseRateKpi(),
            },
            details: {
                executionIncidents: { ...executionSummary, withoutStartEventCount },
                reschedules: { ...rescheduleQuality, eligibleDispatchCount: eligibleIds.size },
                complaints: {
                    caseCount: complaintQuality.caseCount, dispatchesWithCaseCount: complaintQuality.dispatchesWithCaseCount,
                    deliveredDispatchCount: deliveredIds.length, decidedWithoutTimestampsCount: complaintQuality.decidedWithoutTimestampsCount,
                    open: complaintQuality.open,
                },
            },
            tables: {
                cases: paginate(toCaseItems(cases, now, order), page, limit),
                dispatches: paginate(sortById(dispatchItems, (item) => item.dispatchId, order), page, limit),
            },
            sources: [
                'dispatches', 'dispatch_events', 'dispatch_incident_facts', 'dispatch_reschedules', 'delivery_complaint_cases',
                ...(options.ratingsAuthorized ? ['dispatch_ratings'] : []),
            ],
        };
    }
}
