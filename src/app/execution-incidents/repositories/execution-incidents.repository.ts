import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { DispatchStatusEnum } from '../../../shared/enums/dispatch-status.enum.js';
import { FROM_TS, TO_TS } from '../../delivery-promise/repositories/delivery-promise.sql.js';
import type { CausalClass, ExecutionIncidentRow, ExecutionStartRow, Severity } from '../domain/execution-incident-rate.js';

/**
 * The cohort of the period and the narrowing of the numerator. `from`/`to` are Bolivia days (inclusive), placed by the start of the
 * execution; `zoneId` is the CURRENT zone of the delivery (`dispatch_execution_starts` does not keep the zone it had when it started).
 * The causal class, severity and attempt flag narrow the incidents only: the denominator stays the cohort.
 */
export interface ExecutionIncidentFilters {
    from: string;
    to: string;
    zoneId?: number;
    causalClass?: CausalClass;
    severity?: Severity;
    countsAsAttempt?: boolean;
}

/** `$1` from, `$2` to, `$3` zone (NULL = all). Nothing here is built from user text. */
const COHORT_SQL = `s.execution_started_at >= ${FROM_TS} AND s.execution_started_at < ${TO_TS} AND ($3::int IS NULL OR s.delivery_zone_id = $3::int)`;

/** The deliveries that started their execution in the period: the denominator. One row per delivery (the view groups them). */
const STARTS_SQL = `
    SELECT s.dispatch_id
      FROM dispatch_execution_starts s
     WHERE ${COHORT_SQL}
     ORDER BY s.dispatch_id`;

/** The valid incidents of those deliveries, with the cause in force. `$4` class, `$5` severity, `$6` counts as attempt (NULL = no filter). */
const INCIDENTS_SQL = `
    SELECT i.dispatch_incident_id::text AS dispatch_incident_id, i.dispatch_id, i.occurred_at, i.execution_started_at, i.reason_code,
           i.causal_class, i.confirmed_by_vehicle_failure, i.severity, i.counts_as_attempt, i.reconstructed
      FROM dispatch_execution_incidents i
      JOIN dispatch_execution_starts s ON s.dispatch_id = i.dispatch_id
     WHERE ${COHORT_SQL}
       AND ($4::text IS NULL OR i.causal_class = $4::text)
       AND ($5::text IS NULL OR i.severity = $5::text)
       AND ($6::boolean IS NULL OR i.counts_as_attempt = $6::boolean)
     ORDER BY i.occurred_at, i.dispatch_incident_id`;

/**
 * Deliveries of the period that must have gone in transit (their status says they did) but have no start event: they are not in the
 * cohort and nothing is inferred for them. Placed by the end of the promise window, else the closing, else the creation (as ST-300.1).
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
        const rows: { dispatch_id: number }[] = await this.dataSource.query(STARTS_SQL, [filters.from, filters.to, filters.zoneId ?? null]);
        return rows.map((row) => ({ dispatchId: row.dispatch_id }));
    }

    async listIncidents(filters: ExecutionIncidentFilters): Promise<ExecutionIncidentRow[]> {
        const rows: IncidentSqlRow[] = await this.dataSource.query(INCIDENTS_SQL, [
            filters.from, filters.to, filters.zoneId ?? null, filters.causalClass ?? null, filters.severity ?? null, filters.countsAsAttempt ?? null,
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
