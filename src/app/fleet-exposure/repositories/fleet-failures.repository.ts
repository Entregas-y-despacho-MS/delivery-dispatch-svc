import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, type EntityManager } from 'typeorm';
import { OPERATING_TIME_ZONE } from '../../../modules/dispatch/dispatches/utils/operating-date.util.js';
import type { ReportGranularity } from '../domain/fleet-exposure.js';

export interface FleetFilters {
    from: string;
    to: string;
    zoneId?: number;
    vehicleType?: string;
    shift?: string;
}

const params = (f: FleetFilters) => [f.from, f.to, f.zoneId ?? null, f.vehicleType ?? null, f.shift ?? null];

/**
 * `exposure`: the vehicle-days of the range (the denominator). `failures`: the valid mechanical breakdowns that happened during
 * an operation on one of those same vehicle-days (the numerator), so both always answer to the same filters. The zone is the one
 * of the route that put the vehicle into operation; the shift is morning when it started before 12:00 in Bolivia.
 * Parameters: `$1` from, `$2` to, `$3` zone id, `$4` vehicle type, `$5` shift (the last three may be NULL).
 */
const EXPOSURE_CTE = `
    exposure AS (
        SELECT o.vehicle_id, o.shift_date, v.plate, v.type AS vehicle_type, o.reconstructed
          FROM vehicle_operating_days o
          JOIN vehicles v ON v.vehicle_id = o.vehicle_id
          JOIN route_batches b ON b.route_batch_id = o.route_batch_id
         WHERE o.shift_date BETWEEN $1::date AND $2::date
           AND ($3::int IS NULL OR b.delivery_zone_id = $3::int)
           AND ($4::text IS NULL OR v.type = $4::text)
           AND ($5::text IS NULL OR $5::text = CASE WHEN EXTRACT(HOUR FROM o.first_started_at AT TIME ZONE '${OPERATING_TIME_ZONE}') < 12 THEN 'morning' ELSE 'afternoon' END)
    ), failures AS (
        SELECT e.vehicle_failure_event_id, e.vehicle_id, x.shift_date, e.severity_snapshot AS severity, e.occurred_at
          FROM vehicle_failure_events e
          JOIN route_batches b ON b.route_batch_id = e.route_batch_id
          JOIN exposure x ON x.vehicle_id = e.vehicle_id AND x.shift_date = b.shift_date
         WHERE e.classification = 'mechanical_breakdown' AND e.voided_at IS NULL
    )`;

export interface FleetTotalsRow {
    failures: number;
    vehicleDays: number;
    vehicles: number;
    reconstructedDays: number;
}

export interface FleetLeftOutRow {
    accidents: number;
    routineMaintenance: number;
    voided: number;
    outsideOperation: number;
}

export interface FleetPeriodRow {
    period: string;
    failures: number;
    vehicleDays: number;
}

export interface FleetVehicleRow {
    vehicleId: number;
    plate: string;
    vehicleType: string;
    vehicleDays: number;
    failures: number;
    minor: number;
    moderate: number;
    critical: number;
    lastFailureAt: Date | null;
    lastMaintenanceId: number | null;
    lastMaintenanceStatus: string | null;
    lastMaintenanceAt: Date | null;
    openInspectionAlert: boolean;
}

export interface FleetEventRow {
    failureId: number;
    occurredAt: Date;
    reportedAt: Date;
    classification: string;
    incidentTypeCode: string;
    severity: string;
    plate: string;
    routeBatchId: number | null;
    driverId: number | null;
    vehicleMaintenanceId: number | null;
    maintenanceStatus: string | null;
    dispatchIncidentId: string | null;
    voidedAt: Date | null;
    voidReason: string | null;
}

@Injectable()
export class FleetFailuresRepository {
    constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

    async totals(filters: FleetFilters): Promise<FleetTotalsRow> {
        const [row]: FleetTotalsRow[] = await this.dataSource.query(
            `WITH ${EXPOSURE_CTE}
             SELECT (SELECT COUNT(*)::int FROM failures) AS failures,
                    COUNT(*)::int AS "vehicleDays",
                    COUNT(DISTINCT vehicle_id)::int AS vehicles,
                    COUNT(*) FILTER (WHERE reconstructed)::int AS "reconstructedDays"
               FROM exposure`,
            params(filters),
        );
        return row!;
    }

    /** What the range registered and the rate leaves out. Only the dates and the vehicle type apply: these have no operation to filter by. */
    async leftOut(filters: FleetFilters): Promise<FleetLeftOutRow> {
        const [row]: FleetLeftOutRow[] = await this.dataSource.query(
            `SELECT COUNT(*) FILTER (WHERE e.voided_at IS NULL AND e.classification = 'accident')::int AS accidents,
                    COUNT(*) FILTER (WHERE e.voided_at IS NULL AND e.classification = 'routine_maintenance')::int AS "routineMaintenance",
                    COUNT(*) FILTER (WHERE e.voided_at IS NOT NULL)::int AS voided,
                    COUNT(*) FILTER (WHERE e.voided_at IS NULL AND e.classification = 'mechanical_breakdown' AND e.route_batch_id IS NULL)::int AS "outsideOperation"
               FROM vehicle_failure_events e
               JOIN vehicles v ON v.vehicle_id = e.vehicle_id
              WHERE (e.occurred_at AT TIME ZONE '${OPERATING_TIME_ZONE}')::date BETWEEN $1::date AND $2::date
                AND ($3::text IS NULL OR v.type = $3::text)`,
            [filters.from, filters.to, filters.vehicleType ?? null],
        );
        return row!;
    }

    /** One row per day or week (named by its Monday) that had exposure. */
    async trend(filters: FleetFilters, granularity: ReportGranularity): Promise<FleetPeriodRow[]> {
        return await this.dataSource.query(
            `WITH ${EXPOSURE_CTE}
             SELECT to_char(date_trunc($6::text, x.shift_date::timestamp), 'YYYY-MM-DD') AS period,
                    COUNT(f.vehicle_failure_event_id)::int AS failures,
                    COUNT(DISTINCT (x.vehicle_id, x.shift_date))::int AS "vehicleDays"
               FROM exposure x
               LEFT JOIN failures f ON f.vehicle_id = x.vehicle_id AND f.shift_date = x.shift_date
              GROUP BY 1 ORDER BY 1`,
            [...params(filters), granularity],
        );
    }

    async countVehicles(filters: FleetFilters): Promise<number> {
        const [row]: { total: number }[] = await this.dataSource.query(
            `WITH ${EXPOSURE_CTE} SELECT COUNT(DISTINCT vehicle_id)::int AS total FROM exposure`,
            params(filters),
        );
        return row?.total ?? 0;
    }

    /** The vehicles that operated in the range, by plate: it is a list to inspect, not a ranking. */
    async vehicles(filters: FleetFilters, limit: number, offset: number): Promise<FleetVehicleRow[]> {
        return await this.dataSource.query(
            `WITH ${EXPOSURE_CTE}, days AS (
                 SELECT vehicle_id, plate, vehicle_type, COUNT(*)::int AS vehicle_days FROM exposure GROUP BY 1, 2, 3
             )
             SELECT d.vehicle_id AS "vehicleId", d.plate, d.vehicle_type AS "vehicleType", d.vehicle_days AS "vehicleDays",
                    COALESCE(f.failures, 0) AS failures, COALESCE(f.minor, 0) AS minor, COALESCE(f.moderate, 0) AS moderate,
                    COALESCE(f.critical, 0) AS critical, f.last_failure_at AS "lastFailureAt",
                    m.vehicle_maintenance_id AS "lastMaintenanceId", m.status AS "lastMaintenanceStatus", m.created_at AS "lastMaintenanceAt",
                    EXISTS (SELECT 1 FROM operational_alerts a
                             WHERE a.kind = 'kpi_event_count' AND a.status = 'open' AND a.vehicle_id = d.vehicle_id) AS "openInspectionAlert"
               FROM days d
               LEFT JOIN LATERAL (
                    SELECT COUNT(*)::int AS failures,
                           COUNT(*) FILTER (WHERE severity = 'minor')::int AS minor,
                           COUNT(*) FILTER (WHERE severity = 'moderate')::int AS moderate,
                           COUNT(*) FILTER (WHERE severity = 'critical')::int AS critical,
                           MAX(occurred_at) AS last_failure_at
                      FROM failures WHERE failures.vehicle_id = d.vehicle_id
               ) f ON TRUE
               LEFT JOIN LATERAL (
                    SELECT vehicle_maintenance_id, status, created_at FROM vehicle_maintenances
                     WHERE vehicle_id = d.vehicle_id ORDER BY created_at DESC, vehicle_maintenance_id DESC LIMIT 1
               ) m ON TRUE
              ORDER BY d.plate, d.vehicle_id
              LIMIT $6::int OFFSET $7::int`,
            [...params(filters), limit, offset],
        );
    }

    async countEvents(vehicleId: number, from: string, to: string): Promise<number> {
        const [row]: { total: number }[] = await this.dataSource.query(
            `SELECT COUNT(*)::int AS total FROM vehicle_failure_events e
              WHERE e.vehicle_id = $1 AND (e.occurred_at AT TIME ZONE '${OPERATING_TIME_ZONE}')::date BETWEEN $2::date AND $3::date`,
            [vehicleId, from, to],
        );
        return row?.total ?? 0;
    }

    /** Everything registered for one vehicle, also what the rate leaves out, the newest first. */
    async events(vehicleId: number, from: string, to: string, limit: number, offset: number): Promise<FleetEventRow[]> {
        return await this.dataSource.query(
            `SELECT e.vehicle_failure_event_id AS "failureId", e.occurred_at AS "occurredAt", e.reported_at AS "reportedAt",
                    e.classification, e.incident_type_code_snapshot AS "incidentTypeCode", e.severity_snapshot AS severity,
                    e.plate_snapshot AS plate, e.route_batch_id AS "routeBatchId", e.driver_id AS "driverId",
                    e.vehicle_maintenance_id AS "vehicleMaintenanceId", m.status AS "maintenanceStatus",
                    e.dispatch_incident_id AS "dispatchIncidentId", e.voided_at AS "voidedAt", e.void_reason AS "voidReason"
               FROM vehicle_failure_events e
               LEFT JOIN vehicle_maintenances m ON m.vehicle_maintenance_id = e.vehicle_maintenance_id
              WHERE e.vehicle_id = $1 AND (e.occurred_at AT TIME ZONE '${OPERATING_TIME_ZONE}')::date BETWEEN $2::date AND $3::date
              ORDER BY e.occurred_at DESC, e.vehicle_failure_event_id DESC
              LIMIT $4::int OFFSET $5::int`,
            [vehicleId, from, to, limit, offset],
        );
    }

    /** Voids the failure once. `null`: it does not exist; `false`: it was already voided. */
    async voidFailure(manager: EntityManager, failureId: number, userId: number, reason: string): Promise<boolean | null> {
        const [found]: ({ voided_at: Date | null } | undefined)[] = await manager.query(
            `SELECT voided_at FROM vehicle_failure_events WHERE vehicle_failure_event_id = $1 FOR UPDATE`,
            [failureId],
        );
        if (!found) return null;
        if (found.voided_at !== null) return false;
        await manager.query(
            `UPDATE vehicle_failure_events SET voided_at = NOW(), voided_by_user_id = $2, void_reason = $3 WHERE vehicle_failure_event_id = $1`,
            [failureId, userId, reason],
        );
        return true;
    }
}
