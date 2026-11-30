import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { DispatchStatusEnum } from '../../../shared/enums/dispatch-status.enum.js';
import { FROM_TS, TO_TS } from '../../delivery-promise/repositories/delivery-promise.sql.js';
import { WINDOW_CHANGED_SQL } from '../../quality-kpis/repositories/quality.repository.js';
import type { CausalClass, ExecutionIncidentRow, ExecutionStartRow, Severity } from '../domain/execution-incident-rate.js';

/**
 * The cohort of the period and the narrowing of the numerator. `from`/`to` are Bolivia days (inclusive), placed by the start of the
 * execution; `zoneId` is the CURRENT zone of the delivery (`dispatch_execution_starts` does not keep the zone it had when it started).
 * `status` (current status of the delivery) and `rescheduled` (its window was ever changed) narrow the cohort, so they change both sides of
 * the rate. The causal class, severity, attempt flag and incident reason narrow the incidents only: the denominator stays the cohort.
 */
export interface ExecutionIncidentFilters {
    from: string;
    to: string;
    zoneId?: number;
    status?: string;
    rescheduled?: boolean;
    causalClass?: CausalClass;
    severity?: Severity;
    countsAsAttempt?: boolean;
    /** Reason of the catalog (ID) the incident was registered with. */
    incidentReasonId?: number;
}

/** Whether the window of the delivery was ever changed (a route reassignment alone is not a reschedule). */
const RESCHEDULED_SQL = `EXISTS (SELECT 1 FROM dispatch_reschedules r WHERE r.dispatch_id = s.dispatch_id AND ${WINDOW_CHANGED_SQL})`;

/** The deliveries that started in the period. `$1` from, `$2` to, `$3` zone, `$4` current status, `$5` rescheduled (NULL = no filter). Nothing here is built from user text. */
const COHORT_FROM = `
      FROM dispatch_execution_starts s
      JOIN dispatches d ON d.dispatch_id = s.dispatch_id
      JOIN dispatch_statuses st ON st.dispatch_status_id = d.dispatch_status_id`;

const COHORT_WHERE = `
     WHERE s.execution_started_at >= ${FROM_TS} AND s.execution_started_at < ${TO_TS}
       AND ($3::int IS NULL OR s.delivery_zone_id = $3::int)
       AND ($4::text IS NULL OR st.name = $4::text)
       AND ($5::boolean IS NULL OR ${RESCHEDULED_SQL} = $5::boolean)`;

/** The deliveries that started their execution in the period: the denominator. One row per delivery (the view groups them). */
const STARTS_SQL = `
    SELECT s.dispatch_id, st.name AS status, ${RESCHEDULED_SQL} AS rescheduled
    ${COHORT_FROM}
    ${COHORT_WHERE}
     ORDER BY s.dispatch_id`;

/** The valid incidents of those deliveries, with the cause in force. `$6` class, `$7` severity, `$8` counts as attempt, `$9` reason (NULL = no filter). */
const INCIDENTS_SQL = `
    SELECT i.dispatch_incident_id::text AS dispatch_incident_id, i.dispatch_id, i.occurred_at, i.execution_started_at, i.reason_code,
           i.causal_class, i.confirmed_by_vehicle_failure, i.severity, i.counts_as_attempt, i.reconstructed
    ${COHORT_FROM}
      JOIN dispatch_execution_incidents i ON i.dispatch_id = s.dispatch_id
    ${COHORT_WHERE}
       AND ($6::text IS NULL OR i.causal_class = $6::text)
       AND ($7::text IS NULL OR i.severity = $7::text)
       AND ($8::boolean IS NULL OR i.counts_as_attempt = $8::boolean)
       AND ($9::int IS NULL OR EXISTS (SELECT 1 FROM dispatch_incidents di WHERE di.dispatch_incident_id = i.dispatch_incident_id AND di.incident_reason_id = $9::int))
     ORDER BY i.occurred_at, i.dispatch_incident_id`;

/**
 * Deliveries of the period that must have gone in transit (their status says they did) but have no start event: they are not in the
 * cohort and nothing is inferred for them. Placed by the end of the promise window, else the closing, else the creation (as ST-300.1).
 * Only the zone narrows it: the status and the reschedule filters describe the cohort, which these deliveries are not in.
 */
const WITHOUT_START_SQL = `
    SELECT COUNT(*)::int AS total
      FROM dispatches d
      JOIN dispatch_types t ON t.dispatch_type_id = d.dispatch_type_id AND t.name = 'delivery'
      JOIN dispatch_statuses st ON st.dispatch_status_id = d.dispatch_status_id
     WHERE st.name IN ('${DispatchStatusEnum.IN_TRANSIT}', '${DispatchStatusEnum.DELIVERED}', '${DispatchStatusEnum.NOT_DELIVERED}', '${DispatchStatusEnum.INCIDENT}')
       AND COALESCE(d.scheduled_window_end, d.closed_at, d.created_at) >= ${FROM_TS}
       AND COALESCE(d.scheduled_window_end, d.closed_at, d.created_at) < ${TO_TS}
       AND ($3::int IS NULL OR d.delivery_zone_id = $3::int)
       AND NOT EXISTS (SELECT 1 FROM dispatch_execution_starts s WHERE s.dispatch_id = d.dispatch_id)`;

interface IncidentSqlRow {
    dispatch_incident_id: string;
    dispatch_id: number;
    occurred_at: Date;
    execution_started_at: Date;
    reason_code: string;
    causal_class: CausalClass;
    confirmed_by_vehicle_failure: boolean;
    severity: Severity;
    counts_as_attempt: boolean;
    reconstructed: boolean;
}

/** Reads the views of ST-385.1. The rules are in `domain/`; nothing here writes. */
@Injectable()
export class ExecutionIncidentsRepository {
    constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

    async listStarts(filters: ExecutionIncidentFilters): Promise<ExecutionStartRow[]> {
        const rows: { dispatch_id: number; status: string; rescheduled: boolean }[] = await this.dataSource.query(STARTS_SQL, [
            filters.from, filters.to, filters.zoneId ?? null, filters.status ?? null, filters.rescheduled ?? null,
        ]);
        return rows.map((row) => ({ dispatchId: row.dispatch_id, status: row.status, rescheduled: row.rescheduled === true }));
    }

    async listIncidents(filters: ExecutionIncidentFilters): Promise<ExecutionIncidentRow[]> {
        const rows: IncidentSqlRow[] = await this.dataSource.query(INCIDENTS_SQL, [
            filters.from, filters.to, filters.zoneId ?? null, filters.status ?? null, filters.rescheduled ?? null,
            filters.causalClass ?? null, filters.severity ?? null, filters.countsAsAttempt ?? null, filters.incidentReasonId ?? null,
        ]);
        return rows.map((row) => ({
            dispatchIncidentId: row.dispatch_incident_id,
            dispatchId: row.dispatch_id,
            occurredAt: new Date(row.occurred_at),
            executionStartedAt: new Date(row.execution_started_at),
            reasonCode: row.reason_code,
            causalClass: row.causal_class,
            confirmedByVehicleFailure: row.confirmed_by_vehicle_failure === true,
            severity: row.severity,
            countsAsAttempt: row.counts_as_attempt,
            reconstructed: row.reconstructed,
        }));
    }

    async countWithoutStartEvent(filters: Pick<ExecutionIncidentFilters, 'from' | 'to' | 'zoneId'>): Promise<number> {
        const [row]: { total: number }[] = await this.dataSource.query(WITHOUT_START_SQL, [filters.from, filters.to, filters.zoneId ?? null]);
        return Number(row?.total ?? 0);
    }
}
