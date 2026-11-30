import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { FROM_TS, TO_TS } from '../../delivery-promise/repositories/delivery-promise.sql.js';

/** Filters of the appointment cohort. `from` and `to` are Bolivia days (`YYYY-MM-DD`), both included; the caller has validated the range. */
export interface PickupAppointmentQuery {
    from: string;
    to: string;
    supplierId?: string;
    warehouseId?: number;
    zoneId?: number;
    status?: string;
}

/** The raw facts of one measured appointment. Nothing is classified here: the rows go to `classifyPickupAppointment`. */
export interface PickupAppointmentRow {
    dispatchId: number;
    status: string;
    purchaseOrderRef: string | null;
    supplierId: string | null;
    supplierName: string | null;
    destinationWarehouseId: number | null;
    windowStart: Date;
    windowEnd: Date;
    /** `scheduled`, `rescheduled` or `previous_window` (reconstructed): where the measured window comes from. */
    windowSource: string;
    appointmentCount: number;
    hasReconstructedVersions: boolean;
    /** The window was changed after it had expired: the expired one stays measured. */
    replacedAfterExpiry: boolean;
    pickedUpAt: Date | null;
    cancelledAt: Date | null;
    excludedByCancellation: boolean;
}

/**
 * Appointments measured by `supplier_pickup_measured_appointments` (ST-387.1: the accepted window, never the one in force after a late change)
 * whose window ends in the range. Parameters: `$1` from, `$2` to (Bolivia days), `$3` supplier id, `$4` destination warehouse id, `$5` zone id,
 * `$6` current status (the last four may be NULL = no filter). The range includes the future ones: they are counted apart, not hidden.
 * The supplier is not a column: it is read from the most recent dispatch event that carries `metadata.supplier.supplierId`.
 */
export const PICKUP_APPOINTMENT_ROWS_SQL = `
    SELECT m.dispatch_id, s.name AS status, m.purchase_order_ref,
           sup.supplier_id, sup.supplier_name, d.destination_warehouse_id,
           m.window_start, m.window_end, m.source AS window_source, m.appointment_count, m.has_reconstructed_versions,
           m.replaced_after_expiry, m.picked_up_at, m.cancelled_at, m.excluded_by_cancellation
      FROM supplier_pickup_measured_appointments m
      JOIN dispatches d ON d.dispatch_id = m.dispatch_id
      JOIN dispatch_statuses s ON s.dispatch_status_id = d.dispatch_status_id
      LEFT JOIN LATERAL (
            SELECT e.metadata->'supplier'->>'supplierId' AS supplier_id, e.metadata->'supplier'->>'name' AS supplier_name
              FROM dispatch_events e
             WHERE e.dispatch_id = m.dispatch_id AND e.metadata->'supplier'->>'supplierId' IS NOT NULL
             ORDER BY e.created_at DESC, e.dispatch_event_id DESC
             LIMIT 1
      ) sup ON TRUE
     WHERE m.window_end >= ${FROM_TS}
       AND m.window_end < ${TO_TS}
       AND ($3::text IS NULL OR sup.supplier_id = $3::text)
       AND ($4::int IS NULL OR d.destination_warehouse_id = $4::int)
       AND ($5::int IS NULL OR d.delivery_zone_id = $5::int)
       AND ($6::text IS NULL OR s.name = $6::text)
     ORDER BY m.window_end, m.dispatch_id`;

interface RawRow {
    dispatch_id: number;
    status: string;
    purchase_order_ref: string | null;
    supplier_id: string | null;
    supplier_name: string | null;
    destination_warehouse_id: number | null;
    window_start: Date;
    window_end: Date;
    window_source: string;
    appointment_count: number;
    has_reconstructed_versions: boolean;
    replaced_after_expiry: boolean;
    picked_up_at: Date | null;
    cancelled_at: Date | null;
    excluded_by_cancellation: boolean;
}

@Injectable()
export class PickupAppointmentKpiRepository {
    constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

    async findAppointments(query: PickupAppointmentQuery): Promise<PickupAppointmentRow[]> {
        const rows: RawRow[] = await this.dataSource.query(PICKUP_APPOINTMENT_ROWS_SQL, [
            query.from, query.to, query.supplierId ?? null, query.warehouseId ?? null, query.zoneId ?? null, query.status ?? null,
        ]);
        return rows.map((row) => ({
            dispatchId: row.dispatch_id,
            status: row.status,
            purchaseOrderRef: row.purchase_order_ref,
            supplierId: row.supplier_id,
            supplierName: row.supplier_name,
            destinationWarehouseId: row.destination_warehouse_id,
            windowStart: row.window_start,
            windowEnd: row.window_end,
            windowSource: row.window_source,
            appointmentCount: row.appointment_count,
            hasReconstructedVersions: row.has_reconstructed_versions,
            replacedAfterExpiry: row.replaced_after_expiry,
            pickedUpAt: row.picked_up_at,
            cancelledAt: row.cancelled_at,
            excludedByCancellation: row.excluded_by_cancellation,
        }));
    }
}
