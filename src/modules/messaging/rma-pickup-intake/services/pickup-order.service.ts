import { Injectable } from '@nestjs/common';
import { DispatchCancelService } from '../../../../app/dispatch-reschedule/services/dispatch-cancel.service.js';
import { RejectedMessageException } from '../../../../plugins/messaging/exceptions/rejected-message.exception.js';
import type { TransactionOptions } from '../../../../plugins/messaging/inbound-message-transaction.port.js';
import type { ManualPickupCreated, ManualPickupInput } from '../domain/manual-pickup.types.js';
import { describeRmaChanges, sameChanges, type CurrentRmaPackage, type CurrentRmaPickup, type RmaChanges } from '../domain/rma-pickup-changes.js';
import type { RmaPickupCancelledData, RmaPickupRequestedData } from '../domain/rma-pickup-message.types.js';
import { WarehouseNotAvailableException } from '../exceptions/index.js';

/**
 * Prefix of the `source_order_ref` of the pickups registered by hand (`MANUAL-<tracking code>`): it is how the origin
 * (`manual` or `rma`) is told apart, so no RMA id may start with it (ST-81.2).
 */
export const MANUAL_SOURCE_REF_PREFIX = 'MANUAL-';

interface WarehouseRow {
    warehouse_id: number;
}

interface ZoneRow {
    id: number;
}

interface CreatedDispatch {
    dispatchId: number;
    status: 'pickup_scheduled' | 'address_review';
}

/** The pickup of an RMA that is still the coordinator's to plan: not in a route batch and before any trip. */
const EDITABLE_RMA_STATUSES = new Set(['pickup_scheduled', 'address_review']);

interface RmaPickupRow {
    dispatch_id: number;
    route_batch_id: number | null;
    status: string;
    version: number;
}

/**
 * What `applyFromRma` did with the single pickup of the RMA (ST-308.3):
 * - `created`: first approval, the stop was created;
 * - `updated`: a newer version changed the same stop (`previousStatus` is the one it had);
 * - `attention_required`: the stop is already in a route batch or past `address_review`/`pickup_scheduled`, so it was not touched;
 *   a `change_requires_attention` event and an audit log tell the coordinator;
 *   The event keeps what the version asks for, block by block (`changes`, with the value the stop has and the new one).
 *   A version that takes back what the last alert asked for is also an `attention_required`, with empty `changes` and `withdrawn`.
 * - `unchanged`: the stop is in that situation but the version asks for nothing new (nothing differs, or it asks for exactly what the
 *   last alert already told): no alert, only the version advances.
 * - `ignored_cancelled`: the stop was cancelled, and a later version does not reopen it.
 */
export type RmaPickupCancelOutcome =
    | { kind: 'cancelled'; dispatchId: number; previousStatus: string; version: number }
    | { kind: 'attention_required'; dispatchId: number; status: string }
    | { kind: 'already_cancelled'; dispatchId: number };

export type RmaPickupOutcome =
    | { kind: 'created'; dispatchId: number; status: string }
    | { kind: 'updated'; dispatchId: number; status: string; previousStatus: string; version: number }
    | { kind: 'attention_required'; dispatchId: number; status: string }
    | { kind: 'unchanged'; dispatchId: number; status: string }
    | { kind: 'ignored_cancelled'; dispatchId: number; status: string };

/**
 * Creates pickup orders (`dispatch_type = warehouse_return_pickup`). `createFromRma` is used by the
 * `inventory.return.requested` consumer (ST-238.2); `createManual` by the coordinator's form (ST-81.2). Both write
 * inside the transaction the caller opens.
 */
@Injectable()
export class PickupOrderService {
    constructor(private readonly cancellations: DispatchCancelService) {}

    /**
     * Throws `RejectedMessageException` before writing anything: `reserved_rma_prefix` when the `rmaId` starts with
     * `MANUAL-` (reserved for the pickups the coordinator registers by hand, whose origin is derived from that prefix,
     * ST-81.2) and `unknown_warehouse` when the warehouse does not exist.
     */
    async createFromRma(data: RmaPickupRequestedData, options: TransactionOptions): Promise<CreatedDispatch> {
        const manager = this.manager(options);
        this.assertRmaIdAllowed(data.rmaId);
        const warehouseId = await this.warehouseIdByCode(data.warehouseId, options);
        if (warehouseId === null) {
            throw new RejectedMessageException(
                [{ path: '/data/warehouseId', keyword: 'unknownWarehouse', message: `Unknown warehouse ${data.warehouseId}.` }],
                'unknown_warehouse',
            );
        }

        const zoneId = data.pickupAddress.location ? await this.zoneIdFor(data.pickupAddress.location, options) : null;
        const status: CreatedDispatch['status'] = zoneId !== null ? 'pickup_scheduled' : 'address_review';
        const estimatedBoxes = data.packages?.length ?? null;
        const [created] = (await manager.query(
            `INSERT INTO dispatches (
                dispatch_type_id, dispatch_status_id, source_order_ref, delivery_address, delivery_reference,
                delivery_latitude, delivery_longitude, delivery_zone_id, contact_name, contact_phone, contact_email,
                return_reason, destination_warehouse_id, estimated_boxes, preferred_pickup_date, tracking_code, shipment_ready
             ) VALUES (
                (SELECT dispatch_type_id FROM dispatch_types WHERE name = 'warehouse_return_pickup'),
                (SELECT dispatch_status_id FROM dispatch_statuses WHERE name = $1),
                $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, next_tracking_code(), TRUE
             ) RETURNING dispatch_id`,
            [
                status,
                data.rmaId,
                data.pickupAddress.line,
                data.pickupAddress.reference ?? null,
                data.pickupAddress.location?.latitude ?? null,
                data.pickupAddress.location?.longitude ?? null,
                zoneId,
                data.contact.name,
                data.contact.phone,
                data.contact.email ?? null,
                data.returnReason,
                warehouseId,
                estimatedBoxes,
                data.preferredPickupDate ?? null,
            ],
        )) as { dispatch_id: number }[];
        const dispatchId = created.dispatch_id;

        for (const pkg of data.packages ?? []) {
            await manager.query(
                `INSERT INTO dispatch_packages (dispatch_id, external_package_id, length_cm, width_cm, height_cm, gross_weight_kg)
                 VALUES ($1, $2, $3, $4, $5, $6)`,
                [dispatchId, pkg.packageId, pkg.lengthCm, pkg.widthCm, pkg.heightCm, pkg.grossWeightKg],
            );
        }

        await manager.query(
            `INSERT INTO dispatch_events (dispatch_id, event_type, actor_type, metadata)
             VALUES ($1, 'created_from_rma', 'system', $2::jsonb)`,
            [
                dispatchId,
                JSON.stringify({
                    source: 'inventory',
                    rmaId: data.rmaId,
                    salesOrderId: data.salesOrderId ?? null,
                    recordVersion: data.recordVersion,
                    approvedAt: data.approvedAt,
                }),
            ],
        );

        return { dispatchId, status };
    }

    /**
     * Applies an approved RMA to its single pickup (ST-308.3): creates it the first time and, for a newer `recordVersion`,
     * updates that same stop instead of creating another one (the unique index of `source_order_ref` guarantees one per RMA).
     * An update changes only what Inventory owns: address, contact, warehouse, reason, packages and the planned date; the
     * evidence, the attempts and the receipt of the stop are never touched. The zone and the status are recomputed
     * (`pickup_scheduled` ↔ `address_review`) from the new address.
     * A stop that is already in a route batch, in progress or finished is not modified: the coordinator is alerted instead.
     * Throws `RejectedMessageException` before writing anything (reserved prefix, unknown warehouse).
     */
    async applyFromRma(data: RmaPickupRequestedData, options: TransactionOptions): Promise<RmaPickupOutcome> {
        // Before the lookup: a `MANUAL-…` id is the `source_order_ref` of a pickup registered by hand and must never match it.
        this.assertRmaIdAllowed(data.rmaId);
        const existing = await this.findByRma(data.rmaId, options);
        if (!existing) {
            const created = await this.createFromRma(data, options);
            return { kind: 'created', ...created };
        }
        if (existing.status === 'cancelled') {
            return { kind: 'ignored_cancelled', dispatchId: existing.dispatch_id, status: existing.status };
        }
        if (existing.route_batch_id !== null || !EDITABLE_RMA_STATUSES.has(existing.status)) {
            // What the version asks for is kept in the alert, or it would be lost (the version is stored as applied and resending it does
            // nothing). A version that changes nothing is not worth an alert.
            const changes = await this.changesOf(existing.dispatch_id, data, options);
            const lastAlerted = await this.lastAlertedChanges(existing.dispatch_id, options);
            const withdraws = Object.keys(changes).length === 0 && lastAlerted !== null && Object.keys(lastAlerted as object).length > 0;
            // Nothing to alert when it asks for nothing, or for exactly what the coordinator was already told. The exception is a
            // version that takes back what the last alert asked for (it asks for nothing now): that one is told, so the next
            // version that asks for the same thing again is not mistaken for a repeat.
            if (!withdraws && (Object.keys(changes).length === 0 || sameChanges(changes, lastAlerted))) {
                return { kind: 'unchanged', dispatchId: existing.dispatch_id, status: existing.status };
            }
            await this.alertCoordinator(existing, { rmaId: data.rmaId, recordVersion: data.recordVersion, changeType: 'rma_changed', receivedAt: data.updatedAt, action: 'rma_pickup_update_requires_coordinator', changes, withdrawn: withdraws }, options);
            return { kind: 'attention_required', dispatchId: existing.dispatch_id, status: existing.status };
        }
        return await this.updateFromRma(existing, data, options);
    }

    /** What the new version of the RMA would change on the stop as it is now (`describeRmaChanges`). */
    private async changesOf(dispatchId: number, data: RmaPickupRequestedData, options: TransactionOptions): Promise<RmaChanges> {
        const manager = this.manager(options);
        const [current] = (await manager.query(
            `SELECT d.delivery_address, d.delivery_reference, d.delivery_latitude, d.delivery_longitude, d.contact_name, d.contact_phone,
                    d.contact_email, d.return_reason, w.code AS warehouse_code, d.preferred_pickup_date
               FROM dispatches d LEFT JOIN warehouses w ON w.warehouse_id = d.destination_warehouse_id
              WHERE d.dispatch_id = $1`,
            [dispatchId],
        )) as CurrentRmaPickup[];
        const packages = (await manager.query(
            `SELECT external_package_id, length_cm, width_cm, height_cm, gross_weight_kg FROM dispatch_packages WHERE dispatch_id = $1`,
            [dispatchId],
        )) as CurrentRmaPackage[];
        return describeRmaChanges(current ?? null, packages, data);
    }

    /** The changes of the last alert about this stop's RMA, or `null` when none was raised. */
    private async lastAlertedChanges(dispatchId: number, options: TransactionOptions): Promise<unknown> {
        const [row] = (await this.manager(options).query(
            `SELECT metadata->'changes' AS changes FROM dispatch_events
              WHERE dispatch_id = $1 AND event_type = 'change_requires_attention' AND metadata->>'changeType' = 'rma_changed'
              ORDER BY dispatch_event_id DESC LIMIT 1`,
            [dispatchId],
        )) as { changes: unknown }[];
        return row?.changes ?? null;
    }

    private assertRmaIdAllowed(rmaId: string): void {
        if (rmaId.startsWith(MANUAL_SOURCE_REF_PREFIX)) {
            throw new RejectedMessageException(
                [{ path: '/data/rmaId', keyword: 'reservedPrefix', message: `rmaId must not start with ${MANUAL_SOURCE_REF_PREFIX}.` }],
                'reserved_rma_prefix',
            );
        }
    }

    private async updateFromRma(existing: RmaPickupRow, data: RmaPickupRequestedData, options: TransactionOptions): Promise<RmaPickupOutcome> {
        const manager = this.manager(options);
        const warehouseId = await this.warehouseIdByCode(data.warehouseId, options);
        if (warehouseId === null) {
            throw new RejectedMessageException(
                [{ path: '/data/warehouseId', keyword: 'unknownWarehouse', message: `Unknown warehouse ${data.warehouseId}.` }],
                'unknown_warehouse',
            );
        }
        const zoneId = data.pickupAddress.location ? await this.zoneIdFor(data.pickupAddress.location, options) : null;
        const status = zoneId !== null ? 'pickup_scheduled' : 'address_review';
        await manager.query(
            `UPDATE dispatches SET
                dispatch_status_id = (SELECT dispatch_status_id FROM dispatch_statuses WHERE name = $1),
                delivery_address = $2, delivery_reference = $3, delivery_latitude = $4, delivery_longitude = $5,
                delivery_zone_id = $6, contact_name = $7, contact_phone = $8, contact_email = $9, return_reason = $10,
                destination_warehouse_id = $11, estimated_boxes = COALESCE($12, estimated_boxes),
                preferred_pickup_date = $13, updated_at = NOW()
              WHERE dispatch_id = $14`,
            [
                status,
                data.pickupAddress.line,
                data.pickupAddress.reference ?? null,
                data.pickupAddress.location?.latitude ?? null,
                data.pickupAddress.location?.longitude ?? null,
                zoneId,
                data.contact.name,
                data.contact.phone,
                data.contact.email ?? null,
                data.returnReason,
                warehouseId,
                data.packages?.length ?? null,
                data.preferredPickupDate ?? null,
                existing.dispatch_id,
            ],
        );
        if (data.packages !== undefined) await this.syncPackages(existing.dispatch_id, data.packages, options);
        await manager.query(
            `INSERT INTO dispatch_events (dispatch_id, event_type, actor_type, metadata)
             VALUES ($1, 'updated_from_rma', 'system', $2::jsonb)`,
            [
                existing.dispatch_id,
                JSON.stringify({
                    source: 'inventory',
                    rmaId: data.rmaId,
                    recordVersion: data.recordVersion,
                    approvedAt: data.approvedAt,
                    previousStatus: existing.status,
                    status,
                }),
            ],
        );
        return { kind: 'updated', dispatchId: existing.dispatch_id, status, previousStatus: existing.status, version: existing.version };
    }

    /**
     * The message carries the packages in force: the ones it names are inserted or updated, and a stop's package the
     * message no longer lists is removed unless a receipt item already points at it (the receipt is never altered).
     */
    private async syncPackages(dispatchId: number, packages: NonNullable<RmaPickupRequestedData['packages']>, options: TransactionOptions): Promise<void> {
        const manager = this.manager(options);
        for (const pkg of packages) {
            await manager.query(
                `INSERT INTO dispatch_packages (dispatch_id, external_package_id, length_cm, width_cm, height_cm, gross_weight_kg)
                 VALUES ($1, $2, $3, $4, $5, $6)
                 ON CONFLICT (dispatch_id, external_package_id) DO UPDATE
                    SET length_cm = EXCLUDED.length_cm, width_cm = EXCLUDED.width_cm, height_cm = EXCLUDED.height_cm,
                        gross_weight_kg = EXCLUDED.gross_weight_kg, updated_at = NOW()`,
                [dispatchId, pkg.packageId, pkg.lengthCm, pkg.widthCm, pkg.heightCm, pkg.grossWeightKg],
            );
        }
        await manager.query(
            `DELETE FROM dispatch_packages p
              WHERE p.dispatch_id = $1 AND NOT (p.external_package_id = ANY($2::text[]))
                AND NOT EXISTS (SELECT 1 FROM warehouse_receipt_items i WHERE i.package_id = p.dispatch_package_id)`,
            [dispatchId, packages.map((pkg) => pkg.packageId)],
        );
    }

    /**
     * Cancels the single stop of an RMA, only because Inventory confirmed the cancellation (ST-308.3). The stop must not be
     * in a route batch nor past `address_review`/`pickup_scheduled`: otherwise it is left as it is and the coordinator is
     * alerted, because a cancelled stop must not keep occupying a route. Repeating the cancellation of a cancelled stop does
     * nothing. Throws `RejectedMessageException` (`unknown_rma`) before writing when the RMA has no stop.
     */
    async cancelFromRma(data: RmaPickupCancelledData, options: TransactionOptions): Promise<RmaPickupCancelOutcome> {
        this.assertRmaIdAllowed(data.rmaId); // a `MANUAL-…` id must never match a pickup registered by hand
        // Read without locking: `cancelByInventory` takes the locks in the order everyone uses (the batch, then the dispatch).
        const [row] = (await this.manager(options).query(
            `SELECT d.dispatch_id FROM dispatches d JOIN dispatch_types t ON t.dispatch_type_id = d.dispatch_type_id
              WHERE t.name = 'warehouse_return_pickup' AND d.source_order_ref = $1
              ORDER BY d.dispatch_id LIMIT 1`,
            [data.rmaId],
        )) as { dispatch_id: number }[];
        if (!row) {
            throw new RejectedMessageException(
                [{ path: '/data/rmaId', keyword: 'unknownRma', message: `RMA ${data.rmaId} has no pickup.` }],
                'unknown_rma',
            );
        }
        const outcome = await this.cancellations.cancelByInventory(this.manager(options), row.dispatch_id, {
            rmaId: data.rmaId,
            reasonCode: data.reasonCode,
            occurredAt: new Date(data.cancelledAt),
            recordVersion: data.recordVersion,
            cancellationRequestId: data.cancellationRequestId ?? null,
        });
        if (outcome.kind === 'attention_required') {
            await this.alertCoordinator(
                { dispatch_id: outcome.dispatchId, status: outcome.status },
                { rmaId: data.rmaId, recordVersion: data.recordVersion, changeType: 'rma_cancelled', receivedAt: data.cancelledAt, action: 'rma_pickup_cancel_requires_coordinator' },
                options,
            );
        }
        return outcome;
    }

    /** The coordinator has to decide: records the event the dispatch board reads and an audit log, and changes nothing else. */
    private async alertCoordinator(
        existing: Pick<RmaPickupRow, 'dispatch_id' | 'status'>,
        change: { rmaId: string; recordVersion: number; changeType: 'rma_changed' | 'rma_cancelled'; receivedAt: string; action: string; changes?: RmaChanges; withdrawn?: boolean },
        options: TransactionOptions,
    ): Promise<void> {
        const manager = this.manager(options);
        await manager.query(
            `INSERT INTO dispatch_events (dispatch_id, event_type, actor_type, metadata)
             VALUES ($1, 'change_requires_attention', 'system', $2::jsonb)`,
            [
                existing.dispatch_id,
                JSON.stringify({
                    source: 'inventory',
                    rmaId: change.rmaId,
                    changeType: change.changeType,
                    recordVersion: change.recordVersion,
                    receivedAt: change.receivedAt,
                    status: existing.status,
                    ...(change.changes && { changedBlocks: Object.keys(change.changes), changes: change.changes }),
                    ...(change.withdrawn && { withdrawn: true }),
                }),
            ],
        );
        await manager.query(`INSERT INTO audit_logs (action, detail) VALUES ($1, $2)`, [
            change.action,
            JSON.stringify({ rmaId: change.rmaId, dispatchId: existing.dispatch_id, status: existing.status, recordVersion: change.recordVersion }),
        ]);
    }

    private async findByRma(rmaId: string, options: TransactionOptions): Promise<RmaPickupRow | null> {
        const [row] = (await this.manager(options).query(
            `SELECT d.dispatch_id, d.route_batch_id, s.name AS status, d.version
               FROM dispatches d
               JOIN dispatch_types t ON t.dispatch_type_id = d.dispatch_type_id
               JOIN dispatch_statuses s ON s.dispatch_status_id = d.dispatch_status_id
              WHERE t.name = 'warehouse_return_pickup' AND d.source_order_ref = $1
              ORDER BY d.dispatch_id LIMIT 1 FOR UPDATE OF d`,
            [rmaId],
        )) as RmaPickupRow[];
        return row ?? null;
    }

    /**
     * Registers a pickup by hand (ST-81.2) inside the caller's transaction. The form marks the point on the map, so
     * the coordinates are always given, but that point may not fall inside any known delivery zone — same as a
     * delivery (D-19), that case starts in `address_review` instead of `pickup_scheduled`, since the generator
     * needs a zone to place it in a batch. Its `source_order_ref` is `MANUAL-<tracking code>`, which is
     * how the origin is told apart from an RMA. The RMA the coordinator may mention goes only in the metadata of
     * the `created_manually` event: as `source_order_ref` it would collide with the unique index when the message
     * of that RMA arrives later.
     * Throws `WarehouseNotAvailableException` (422) before writing anything when the warehouse is not usable.
     */
    async createManual(input: ManualPickupInput, userId: number, options: TransactionOptions): Promise<ManualPickupCreated> {
        const manager = this.manager(options);
        const warehouseId = await this.warehouseIdByCode(input.warehouseCode, options);
        if (warehouseId === null) throw new WarehouseNotAvailableException(input.warehouseCode);

        const zoneId = await this.zoneIdFor({ latitude: input.latitude, longitude: input.longitude }, options);
        const status: ManualPickupCreated['status'] = zoneId !== null ? 'pickup_scheduled' : 'address_review';
        const [{ code: trackingCode }] = (await manager.query('SELECT next_tracking_code() AS code')) as { code: string }[];
        const sourceOrderRef = `${MANUAL_SOURCE_REF_PREFIX}${trackingCode}`;
        const [created] = (await manager.query(
            `INSERT INTO dispatches (
                dispatch_type_id, dispatch_status_id, source_order_ref, tracking_code, delivery_address, delivery_reference,
                delivery_latitude, delivery_longitude, delivery_zone_id, contact_name, contact_phone, contact_email,
                return_reason, package_contents, destination_warehouse_id, estimated_boxes, preferred_pickup_date, shipment_ready
             ) VALUES (
                (SELECT dispatch_type_id FROM dispatch_types WHERE name = 'warehouse_return_pickup'),
                (SELECT dispatch_status_id FROM dispatch_statuses WHERE name = $1),
                $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
                ($16::date)::timestamp AT TIME ZONE 'America/La_Paz', TRUE
             ) RETURNING dispatch_id`,
            [
                status,
                sourceOrderRef,
                trackingCode,
                input.address,
                input.reference ?? null,
                input.latitude,
                input.longitude,
                zoneId,
                input.contactName,
                input.contactPhone,
                input.contactEmail ?? null,
                input.returnReason,
                input.packageContents,
                warehouseId,
                input.estimatedBoxes ?? null,
                input.preferredPickupDate,
            ],
        )) as { dispatch_id: number }[];
        const dispatchId = created.dispatch_id;

        await manager.query(
            `INSERT INTO dispatch_events (dispatch_id, event_type, actor_user_id, actor_type, metadata)
             VALUES ($1, 'created_manually', $2, 'user', $3::jsonb)`,
            [
                dispatchId,
                userId,
                JSON.stringify({
                    source: 'manual',
                    rmaId: input.rmaId ?? null,
                    warehouseCode: input.warehouseCode,
                    preferredPickupDate: input.preferredPickupDate,
                }),
            ],
        );

        return { dispatchId, status, trackingCode, sourceOrderRef };
    }

    /** Same zone-matching rule a delivery uses at creation (D-19): the point's polygon, or `null` if none contains it. */
    private async zoneIdFor(location: { latitude: number; longitude: number }, options: TransactionOptions): Promise<number | null> {
        const [zone] = (await this.manager(options).query(
            `SELECT delivery_zone_id AS id FROM delivery_zones
              WHERE deleted_at IS NULL AND boundary IS NOT NULL
                AND boundary @> point($1::float8, $2::float8)
              ORDER BY delivery_zone_id LIMIT 1`,
            [location.longitude, location.latitude],
        )) as ZoneRow[];
        return zone?.id ?? null;
    }

    private async warehouseIdByCode(code: string, options: TransactionOptions): Promise<number | null> {
        const [row] = (await this.manager(options).query(
            `SELECT warehouse_id FROM warehouses WHERE code = $1 AND active = TRUE AND deleted_at IS NULL`,
            [code],
        )) as WarehouseRow[];
        return row?.warehouse_id ?? null;
    }

    private manager(options: TransactionOptions) {
        if (!options.manager) throw new Error('Pickup order creation requires the inbound transaction manager.');
        return options.manager;
    }
}
