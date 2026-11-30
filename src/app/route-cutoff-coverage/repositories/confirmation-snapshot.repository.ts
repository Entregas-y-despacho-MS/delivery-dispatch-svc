import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { OPERATING_TIMEZONE } from '../../planning/domain/operating-calendar.js';
import type { ConfirmationEntry, ConfirmationRead } from '../domain/confirmation-universe.js';

export interface ConfirmationHeader {
    shiftDate: string;
    cutoffAt: Date;
    occurrence: string;
    /** `HH:mm` of the deadline that ruled. */
    reviewEndTime: string;
    eligibilityRuleVersion: number;
    windowMinutes: number;
}

/**
 * The service day of a dispatch with no batch: the agreed window; for a customer pickup, the day Inventory asked for; for a
 * rescheduled delivery, the last window agreed for it.
 */
const SERVICE_INSTANT = `
    CASE WHEN t.name = 'warehouse_return_pickup' THEN COALESCE(d.preferred_pickup_date, d.scheduled_window_start)
         WHEN s.name = 'rescheduled' THEN COALESCE(lr.new_window_start, d.scheduled_window_start)
         ELSE d.scheduled_window_start END`;

/** Writes the fixed cutoff of the indicator. */
@Injectable()
export class ConfirmationSnapshotRepository {
    constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

    /** Header and universe are one fact: they are written in one transaction that reads a single state. */
    async inSnapshot<T>(work: (manager: EntityManager) => Promise<T>): Promise<T> {
        return await this.dataSource.transaction('REPEATABLE READ', work);
    }

    /**
     * The header of the cutoff, with the versions of the settings that ruled at that instant (the first known one when the
     * history started later). `null` when the day already has its scheduled cutoff, which is kept.
     */
    async insertHeader(manager: EntityManager, header: ConfirmationHeader): Promise<number | null> {
        const rows: { id: number }[] = await manager.query(
            `INSERT INTO planning_cutoffs
                    (shift_date, cutoff_at, operating_timezone, trigger_type, occurrence, cutoff_kind, snapshot_at,
                     route_cutoff_time_version_id, final_review_end_time_version_id, eligibility_rule_version, eligibility_window_minutes)
             SELECT $1::date, $2::timestamptz, $3, 'scheduled', $4, 'confirmation_deadline', GREATEST(NOW(), $2::timestamptz),
                    (SELECT v.route_cutoff_time_version_id FROM route_cutoff_time_versions v
                      ORDER BY (v.changed_at <= $2::timestamptz) DESC,
                               CASE WHEN v.changed_at <= $2::timestamptz THEN v.changed_at END DESC,
                               v.changed_at, v.route_cutoff_time_version_id DESC
                      LIMIT 1),
                    (SELECT v.final_review_end_time_version_id FROM final_review_end_time_versions v
                      ORDER BY (v.review_end_time = $5) DESC, (v.changed_at <= $2::timestamptz) DESC,
                               CASE WHEN v.changed_at <= $2::timestamptz THEN v.changed_at END DESC,
                               v.changed_at, v.final_review_end_time_version_id DESC
                      LIMIT 1),
                    $6, $7
             ON CONFLICT DO NOTHING
             RETURNING planning_cutoff_id AS id`,
            [header.shiftDate, header.cutoffAt, OPERATING_TIMEZONE, header.occurrence, header.reviewEndTime, header.eligibilityRuleVersion, header.windowMinutes],
        );
        return rows[0]?.id ?? null;
    }

    /**
     * Every dispatch to be served on the day, with or without a batch; a cancelled one is not demand. Covered means that its
     * batch has a `confirmed` manifest written by the cutoff that lists it as planned.
     */
    async readUniverse(manager: EntityManager, shiftDate: string, cutoffAt: Date): Promise<ConfirmationRead[]> {
        return await manager.query(
            `WITH candidates AS (
                SELECT d.dispatch_id FROM dispatches d
                  JOIN route_batches b ON b.route_batch_id = d.route_batch_id
                 WHERE b.shift_date = $1::date AND b.status <> 'cancelled'
                UNION
                SELECT d.dispatch_id FROM dispatches d
                  JOIN dispatch_statuses s ON s.dispatch_status_id = d.dispatch_status_id
                  JOIN dispatch_types t ON t.dispatch_type_id = d.dispatch_type_id
                  LEFT JOIN LATERAL (
                        SELECT r.new_window_start FROM dispatch_reschedules r
                         WHERE r.dispatch_id = d.dispatch_id AND r.new_window_start IS NOT NULL
                         ORDER BY r.created_at DESC, r.dispatch_reschedule_id DESC LIMIT 1
                  ) lr ON TRUE
                 WHERE d.route_batch_id IS NULL
                   AND s.name IN ('pending', 'rescheduled', 'address_review', 'in_planning', 'scheduled', 'pickup_scheduled')
                   AND ((${SERVICE_INSTANT}) AT TIME ZONE '${OPERATING_TIMEZONE}')::date = $1::date
             )
             SELECT d.dispatch_id AS "dispatchId", d.dispatch_type_id AS "dispatchTypeId", t.name AS "dispatchType", s.name AS status,
                    b.route_batch_id AS "routeBatchId", b.version AS "routeVersion", b.status AS "batchStatus",
                    CASE WHEN b.route_batch_id IS NULL THEN d.delivery_zone_id ELSE b.delivery_zone_id END AS "deliveryZoneId",
                    CASE WHEN b.route_batch_id IS NULL THEN COALESCE(d.origin_warehouse_id, d.destination_warehouse_id)
                         ELSE b.origin_warehouse_id END AS "originWarehouseId",
                    d.scheduled_window_start AS "scheduledWindowStart",
                    d.promise_notified_at AS "promiseNotifiedAt", d.promise_firmed_at AS "promiseFirmedAt",
                    covered.route_manifest_id AS "confirmedManifestId", covered.route_version AS "confirmedRouteVersion",
                    covered.route_manifest_id IS NULL AND EXISTS (
                        SELECT 1 FROM route_manifests m
                         WHERE m.route_batch_id = b.route_batch_id AND m.kind = 'confirmed' AND m.created_at > $2::timestamptz
                    ) AS "approvedAfterCutoff",
                    CASE WHEN validation.event_type = 'cutoff_failed' THEN validation.reason END AS "validationFailure"
               FROM candidates c
               JOIN dispatches d ON d.dispatch_id = c.dispatch_id
               JOIN dispatch_statuses s ON s.dispatch_status_id = d.dispatch_status_id
               JOIN dispatch_types t ON t.dispatch_type_id = d.dispatch_type_id
               LEFT JOIN route_batches b ON b.route_batch_id = d.route_batch_id
               LEFT JOIN LATERAL (
                    SELECT m.route_manifest_id, m.route_version FROM route_manifests m
                      JOIN route_manifest_stops st ON st.route_manifest_id = m.route_manifest_id
                     WHERE m.route_batch_id = b.route_batch_id AND m.kind = 'confirmed' AND m.created_at <= $2::timestamptz
                       AND b.status IN ('confirmed', 'in_execution', 'closed')
                       AND st.dispatch_id = d.dispatch_id AND st.stop_state = 'planned'
                     ORDER BY m.manifest_version DESC LIMIT 1
               ) covered ON TRUE
               LEFT JOIN LATERAL (
                    SELECT e.event_type, e.reason FROM route_batch_events e
                     WHERE e.route_batch_id = b.route_batch_id AND e.event_type IN ('cutoff_validated', 'cutoff_failed')
                     ORDER BY e.created_at DESC, e.route_batch_event_id DESC LIMIT 1
               ) validation ON TRUE
              WHERE s.name <> 'cancelled'
              ORDER BY d.dispatch_id`,
            [shiftDate, cutoffAt],
        );
    }

    async insertEntries(manager: EntityManager, cutoffId: number, entries: readonly ConfirmationEntry[]): Promise<void> {
        if (entries.length === 0) return;
        await manager.query(
            `INSERT INTO planning_cutoff_dispatches
                (planning_cutoff_id, dispatch_id, universe_status, exclusion_code, exclusion_detail, route_batch_id, route_version,
                 dispatch_type_id, delivery_zone_id, origin_warehouse_id, scheduled_window_start, route_confirmed_at_cutoff,
                 confirmed_manifest_id, block_reason_code, block_reason_detail)
             SELECT $1, x."dispatchId", x."universeStatus", x."exclusionCode", x."exclusionDetail", x."routeBatchId", x."routeVersion",
                    x."dispatchTypeId", x."deliveryZoneId", x."originWarehouseId", x."scheduledWindowStart", x."routeConfirmedAtCutoff",
                    x."confirmedManifestId", x."blockReasonCode", x."blockReasonDetail"
               FROM jsonb_to_recordset($2::jsonb) AS x(
                    "dispatchId" int, "universeStatus" text, "exclusionCode" text, "exclusionDetail" text, "routeBatchId" int,
                    "routeVersion" int, "dispatchTypeId" int, "deliveryZoneId" int, "originWarehouseId" int,
                    "scheduledWindowStart" timestamptz, "routeConfirmedAtCutoff" boolean, "confirmedManifestId" int,
                    "blockReasonCode" text, "blockReasonDetail" text)`,
            [cutoffId, JSON.stringify(entries)],
        );
    }
}
