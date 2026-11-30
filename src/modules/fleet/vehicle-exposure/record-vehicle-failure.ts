import { v7 as uuidv7 } from 'uuid';
import type { EntityManager } from 'typeorm';
import { OPERATING_TIME_ZONE } from '../../dispatch/dispatches/utils/operating-date.util.js';
import { VehicleFailureDataException, VehicleFailureDuplicateException } from './exceptions/index.js';
import type { VehicleFailureClassification } from './vehicle-failure.enum.js';

/** A device clock may be a little ahead; anything further in the future is a mistake. */
const FUTURE_TOLERANCE_MS = 5 * 60_000;

export interface VehicleFailureInput {
    vehicleId: number;
    vehicleMaintenanceId: number;
    vehicleIncidentTypeId: number;
    occurredAt: Date;
    classification: VehicleFailureClassification;
    dispatchIncidentId?: string;
    recordedByUserId: number | null;
}

interface RouteAtInstant {
    route_batch_id: number;
    route_manifest_id: number | null;
    driver_id: number | null;
}

/**
 * ST-386.2 (ES-386) — the failure behind a maintenance, with its real instant. The plate, type and severity are frozen as they are
 * now, and the route is the one the vehicle was running at that instant (started and not yet closed, the same Bolivia day); with
 * no such route the failure did not happen during an operation and the indicator leaves it out. It runs in the transaction of the
 * maintenance: both are written or neither.
 */
export async function recordVehicleFailure(manager: EntityManager, input: VehicleFailureInput, now: Date = new Date()): Promise<void> {
    if (input.occurredAt.getTime() > now.getTime() + FUTURE_TOLERANCE_MS) {
        throw new VehicleFailureDataException('VEHICLE_FAILURE_TIME_INVALID', 'failureOccurredAt cannot be in the future.');
    }
    if (input.dispatchIncidentId !== undefined) {
        // The incident must be of a delivery or pickup that rode on this vehicle.
        const linked: unknown[] = await manager.query(
            `SELECT 1 FROM dispatch_incidents i
               JOIN dispatches d ON d.dispatch_id = i.dispatch_id
               JOIN route_batches b ON b.route_batch_id = d.route_batch_id
              WHERE i.dispatch_incident_id = $1 AND b.vehicle_id = $2`,
            [input.dispatchIncidentId, input.vehicleId],
        );
        if (linked.length === 0) {
            throw new VehicleFailureDataException('VEHICLE_FAILURE_INCIDENT_INVALID', 'dispatchIncidentId must be an incident of a route of this vehicle.');
        }
    }

    const [route]: (RouteAtInstant | undefined)[] = await manager.query(
        `SELECT b.route_batch_id, current.route_manifest_id, current.driver_id
           FROM route_batches b
           JOIN route_manifests started ON started.route_batch_id = b.route_batch_id AND started.kind = 'started'
          CROSS JOIN LATERAL (
                SELECT m.route_manifest_id, m.driver_id, m.vehicle_id FROM route_manifests m
                 WHERE m.route_batch_id = b.route_batch_id AND m.created_at <= GREATEST($2::timestamptz, started.created_at)
                 ORDER BY m.manifest_version DESC LIMIT 1
               ) AS current
          WHERE current.vehicle_id = $1
            AND b.shift_date = ($2::timestamptz AT TIME ZONE '${OPERATING_TIME_ZONE}')::date
            AND started.created_at <= $2::timestamptz
            AND (b.closed_at IS NULL OR b.closed_at >= $2::timestamptz)
          ORDER BY started.created_at DESC
          LIMIT 1`,
        [input.vehicleId, input.occurredAt],
    );

    // No conflict target: any of the unique rules (maintenance, incident, vehicle and instant) means it is already there.
    const rows: unknown[] = await manager.query(
        `INSERT INTO vehicle_failure_events (
             event_uuid, vehicle_id, vehicle_maintenance_id, dispatch_incident_id, vehicle_incident_type_id, route_batch_id,
             route_manifest_id, driver_id, recorded_by_user_id, plate_snapshot, vehicle_type_snapshot,
             incident_type_code_snapshot, severity_snapshot, classification, occurred_at)
         SELECT $1, v.vehicle_id, $3, $4, t.vehicle_incident_type_id, $6, $7, $8, $9, v.plate, v.type, t.code, t.severity, $10, $11
           FROM vehicles v, vehicle_incident_types t
          WHERE v.vehicle_id = $2 AND t.vehicle_incident_type_id = $5
         ON CONFLICT DO NOTHING
         RETURNING vehicle_failure_event_id`,
        [
            uuidv7(), input.vehicleId, input.vehicleMaintenanceId, input.dispatchIncidentId ?? null, input.vehicleIncidentTypeId,
            route?.route_batch_id ?? null, route?.route_manifest_id ?? null, route?.driver_id ?? null, input.recordedByUserId,
            input.classification, input.occurredAt,
        ],
    );
    if (rows.length === 0) throw new VehicleFailureDuplicateException();
}
