import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { OPERATING_TIME_ZONE } from '../../../modules/dispatch/dispatches/utils/operating-date.util.js';
import { BREACH_CATEGORIES } from '../../pickup-appointment-kpi/domain/appointment-cohort.js';
import { classifyAppointments } from '../../pickup-appointment-kpi/domain/pickup-appointment-report.js';
import { PickupAppointmentKpiRepository } from '../../pickup-appointment-kpi/repositories/pickup-appointment-kpi.repository.js';
import type { KpiAlertWindow } from '../domain/kpi-event-alert.js';

/**
 * What one indicator counts for its extra alert: the events, not its value. `supportsZone` is false when the events cannot be
 * placed in a zone, so the exception of a zone is not evaluated for it (it would count the whole operation under a zone's name).
 */
export interface KpiEventCounter {
    readonly supportsZone: boolean;
    count(window: KpiAlertWindow, zoneId: number | null): Promise<number>;
    /**
     * Only for an indicator whose extra alert is about one subject at a time: the count of each one. The alert is then raised per
     * subject, from the global rule alone.
     */
    countBySubject?(window: KpiAlertWindow): Promise<KpiSubjectCount[]>;
}

export interface KpiSubjectCount {
    vehicleId: number;
    plate: string;
    total: number;
}

/** [`from` 00:00, `to` + 1 day 00:00) in Bolivia, from two `YYYY-MM-DD` parameters. Nothing is built from user text. */
const range = (column: string, from: string, to: string) =>
    `${column} >= (${from}::date)::timestamp AT TIME ZONE '${OPERATING_TIME_ZONE}' AND ${column} < ((${to}::date + 1)::timestamp AT TIME ZONE '${OPERATING_TIME_ZONE}')`;

/**
 * ST-388.2 — the event that each indicator counts for the extra alert of its rule. Only the indicators whose events exist today have a
 * counter; the others have no extra alert yet (their rule still stores the threshold, nothing evaluates it) until their event is
 * defined. A counter that is missing is not an error.
 *
 * - `execution_incident_rate`: valid incidents of a delivery in execution (`dispatch_incident_facts`, ST-385.1/385.2), by the zone of the dispatch.
 * - `vehicle_breakdown_rate`: mechanical breakdowns not voided (`vehicle_failure_events`) during an operation, counted for each
 *   vehicle (the inspection alert is per plate). Accidents and routine maintenance are not failures.
 * - `pickup_appointment_compliance`: the breaches of the indicator (late, failed, pending overdue and cancelled after expiry: the same
 *   classification as `GET /reports/pickup-appointments`, ST-387.2), for the whole operation: a supplier pickup has no zone of its own.
 */
@Injectable()
export class KpiEventCounters {
    private readonly counters: Record<string, KpiEventCounter>;

    constructor(
        @InjectDataSource() private readonly dataSource: DataSource,
        private readonly appointments: PickupAppointmentKpiRepository,
    ) {
        this.counters = {
            execution_incident_rate: { supportsZone: true, count: (window, zoneId) => this.countIncidents(window, zoneId) },
            // ST-386.2: the inspection alert is per plate, so it has no zone exceptions.
            vehicle_breakdown_rate: {
                supportsZone: false,
                count: (window, zoneId) => this.countBreakdowns(window, zoneId),
                countBySubject: (window) => this.countBreakdownsByVehicle(window),
            },
            pickup_appointment_compliance: { supportsZone: false, count: (window) => this.countMissedAppointments(window) },
        };
    }

    /** The counter of the indicator, or `null` when its event is not defined yet. */
    for(code: string): KpiEventCounter | null {
        return this.counters[code] ?? null;
    }

    private async countIncidents(window: KpiAlertWindow, zoneId: number | null): Promise<number> {
        // ST-385.2: the events of this indicator are the valid incidents of a delivery in execution (`dispatch_incident_facts`, ST-385.1), the same
        // ones its rate counts: an incident recorded outside execution is not an event of the indicator. The table arrives with migration 043:
        // until it exists there is nothing to count, not an error each run.
        const [exists]: { present: boolean }[] = await this.dataSource.query(`SELECT to_regclass('dispatch_incident_facts') IS NOT NULL AS present`);
        if (!exists?.present) return 0;
        const [row]: { total: number }[] = await this.dataSource.query(
            `SELECT COUNT(*)::int AS total
               FROM dispatch_incident_facts f
               JOIN dispatches d ON d.dispatch_id = f.dispatch_id
              WHERE ${range('f.occurred_at', '$1', '$2')} AND ($3::int IS NULL OR d.delivery_zone_id = $3::int)`,
            [window.from, window.to, zoneId],
        );
        return row?.total ?? 0;
    }

    private async countBreakdowns(window: KpiAlertWindow, zoneId: number | null): Promise<number> {
        // The table arrives with the fleet exposure migration (ST-386.1): until it exists there is nothing to count, not an error each run.
        const [exists]: { present: boolean }[] = await this.dataSource.query(`SELECT to_regclass('vehicle_failure_events') IS NOT NULL AS present`);
        if (!exists?.present) return 0;
        const [row]: { total: number }[] = await this.dataSource.query(
            `SELECT COUNT(*)::int AS total
               FROM vehicle_failure_events e
               LEFT JOIN route_batches rb ON rb.route_batch_id = e.route_batch_id
              WHERE e.classification = 'mechanical_breakdown' AND e.voided_at IS NULL
                AND ${range('e.occurred_at', '$1', '$2')} AND ($3::int IS NULL OR rb.delivery_zone_id = $3::int)`,
            [window.from, window.to, zoneId],
        );
        return row?.total ?? 0;
    }

    /** The breakdowns of each vehicle that happened during an operation, the same ones the indicator counts. */
    private async countBreakdownsByVehicle(window: KpiAlertWindow): Promise<KpiSubjectCount[]> {
        return await this.dataSource.query(
            `SELECT e.vehicle_id AS "vehicleId", v.plate, COUNT(*)::int AS total
               FROM vehicle_failure_events e
               JOIN vehicles v ON v.vehicle_id = e.vehicle_id
              WHERE e.classification = 'mechanical_breakdown' AND e.voided_at IS NULL AND e.route_batch_id IS NOT NULL
                AND ${range('e.occurred_at', '$1', '$2')}
              GROUP BY e.vehicle_id, v.plate
              ORDER BY e.vehicle_id`,
            [window.from, window.to],
        );
    }

    private async countMissedAppointments(window: KpiAlertWindow): Promise<number> {
        const rows = await this.appointments.findAppointments({ from: window.from, to: window.to });
        return classifyAppointments(rows, new Date()).filter((row) => BREACH_CATEGORIES.includes(row.category)).length;
    }
}
