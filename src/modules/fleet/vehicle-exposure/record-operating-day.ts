import type { EntityManager } from 'typeorm';

/**
 * ST-386.2 (ES-386) — the vehicle of a route that starts has operated that day: one row per vehicle and day, whatever the number
 * of routes it ran. It is the denominator of the failures per 100 vehicle-days, so it is written in the transaction of the start.
 * A route without a vehicle adds nothing.
 */
export async function recordOperatingDay(manager: EntityManager, routeBatchId: number, startedAt: Date): Promise<void> {
    await manager.query(
        `INSERT INTO vehicle_operating_days (vehicle_id, shift_date, route_batch_id, first_started_at)
         SELECT vehicle_id, shift_date, route_batch_id, $2::timestamptz FROM route_batches
          WHERE route_batch_id = $1 AND vehicle_id IS NOT NULL
         ON CONFLICT (vehicle_id, shift_date) DO NOTHING`,
        [routeBatchId, startedAt],
    );
}
