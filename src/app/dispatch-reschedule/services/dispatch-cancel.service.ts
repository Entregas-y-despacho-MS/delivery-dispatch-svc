import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { DispatchEventsService } from '../../../modules/dispatch/dispatch-events/services/dispatch-events.service.js';
import { OrderDispatchEventsService } from '../../../modules/audit/order-dispatch-events/services/order-dispatch-events.service.js';
import { ORDER_DISPATCH_ACTIONS } from '../../../modules/audit/order-dispatch-events/domain/order-dispatch-event-actions.js';
import { DispatchStatusPublicationService } from '../../../modules/dispatch/dispatch-status-publication/dispatch-status-publication.service.js';
import { ReturnPickupPublicationService } from '../../../modules/dispatch/return-pickup-publication/return-pickup-publication.service.js';
import { DispatchStatusEnum } from '../../../shared/enums/dispatch-status.enum.js';
import { RouteBatchStatusEnum } from '../../../shared/enums/route-batch-status.enum.js';
import { assertPlausibleIncidentTime } from '../../dispatch-incidents/domain/incident-report.js';
import { DISPATCH_STATUS_CHANGED_EVENT, type DispatchStatusChangedEvent } from '../../dispatch-status/dispatch-status-changed.event.js';
import { RouteBatchClosingService } from '../../route-batch-closing/services/route-batch-closing.service.js';
import { CancelDispatchResultDto } from '../dto/cancel-dispatch-result.dto.js';
import type { CancelDispatchDto } from '../dto/cancel-dispatch.dto.js';
import { cancellableStatusesOf, isCancellableByCoordinator, leavesBatchWhenCancelled } from '../domain/reschedulable-status.js';
import { DispatchCancelNotAllowedException, DispatchTypeNotSupportedException, RmaCancellationRequiresInventoryException } from '../exceptions/index.js';
import { BatchExitService, type BatchExitResult } from './batch-exit.service.js';
import { DispatchLockService } from './dispatch-lock.service.js';
import { recordPromiseCancellation } from '../../../modules/dispatch/dispatch-promise-events/dispatch-promise-history.js';

/** Reason published to the ERP when the coordinator cancels (the cancellations that come from Marketplace carry `ORDER-CANCELLED`). */
export const COORDINATOR_CANCELLED_REASON_CODE = 'COORD-CANCELLED';
/** The same cause in the shape of the Inventory contracts (`^[A-Z][A-Z0-9_]{1,39}$`: no hyphen). */
export const COORDINATOR_CANCEL_REQUEST_REASON_CODE = 'COORD_CANCELLED';

export interface CancelDispatchOptions {
    /** Dispatch type of the calling endpoint; defaults to `delivery`. */
    type?: string;
}

/**
 * Types whose cancellation is announced to the ERP. A pickup (`warehouse_return_pickup`) is not (ST-81.2, D3): the
 * payload would carry the RMA as `salesOrderId` to Marketplace, which receives every status without a filter, and a
 * manual pickup has no RMA at all. Telling Almacén about a cancelled RMA is a pending item (`PENDIENTES.md`).
 */
const PUBLISHES_CANCELLATION_TYPES: readonly string[] = ['delivery'];

/** Batches that have not left yet: an `assigned` stop cancelled in one of them goes out of the batch. */
const NOT_STARTED_BATCH_STATUSES: readonly string[] = [
    RouteBatchStatusEnum.PROVISIONAL,
    RouteBatchStatusEnum.PENDING_FINAL_REVIEW,
    RouteBatchStatusEnum.CONFIRMED,
];

/**
 * An `assigned` stop cancelled before its route leaves goes out of the batch, like a planned one. In a batch
 * `in_execution` it stays: it is a stop the driver cannot take (for example after a failed cotejo). A `closed` or
 * `cancelled` batch is history and is not touched.
 */
function leavesBatchBeforeStart(dispatchStatus: string, batchStatus: string): boolean {
    return dispatchStatus === DispatchStatusEnum.ASSIGNED && NOT_STARTED_BATCH_STATUSES.includes(batchStatus);
}

interface Applied {
    result: CancelDispatchResultDto;
    event: DispatchStatusChangedEvent;
}

/**
 * Cancellation of a delivery by the coordinator (ES-52, ES-241) from any state before the route starts: `pending`,
 * `address_review`, `in_planning`, `scheduled` and `assigned`. The case of `assigned` is a stop the driver cannot take,
 * such as a dispatch left out of the route by a failed cotejo (ST-210.1), which keeps its route batch open (D-50)
 * until someone resolves it.
 *
 * In ONE transaction, locking the batch before the dispatch as the rest of the system does: the
 * `dispatch.transfer.status_changed` message is queued in the outbox (before the event, with its
 * `outboundRecordVersion` kept in the event metadata), the dispatch becomes `cancelled` with an explicit `closed_at`,
 * the audit event is written and the batch is closed when nothing in it is left open (`RouteBatchClosingService`).
 *
 * From `assigned` in a batch already on the street (`in_execution`, the stop left out by a failed cotejo) the dispatch
 * stays linked to its route batch (the history takes the driver and the vehicle from it) and its planning `version`
 * does not move. From `assigned` in a batch that has not left yet (`confirmed`), and from `in_planning` and `scheduled`,
 * it leaves the batch (`BatchExitService`, D-09: the `version` of the dispatch and of the batch go up): otherwise the
 * route could not start with a cancelled stop inside, and the stop would enter the `started` manifest as departing.
 */
@Injectable()
export class DispatchCancelService {
    constructor(
        @InjectDataSource() private readonly dataSource: DataSource,
        private readonly locks: DispatchLockService,
        private readonly publication: DispatchStatusPublicationService,
        private readonly dispatchEvents: DispatchEventsService,
        private readonly closing: RouteBatchClosingService,
        private readonly batchExit: BatchExitService,
        private readonly events: EventEmitter2,
        private readonly orderEvents: OrderDispatchEventsService,
        private readonly returnPickups: ReturnPickupPublicationService,
    ) {}

    /**
     * `options.type` is the dispatch type the calling endpoint serves (default `delivery`): a dispatch of another type
     * answers 409 `DISPATCH_TYPE_NOT_SUPPORTED`, so each endpoint only cancels its own kind.
     */
    async cancel(
        dispatchId: number,
        dto: CancelDispatchDto,
        userId: number,
        options: CancelDispatchOptions = {},
        now: Date = new Date(),
    ): Promise<CancelDispatchResultDto> {
        const type = options.type ?? 'delivery';
        const applied = await this.dataSource.transaction(async (manager) => await this.apply(manager, dispatchId, dto, userId, type, now));
        this.events.emit(DISPATCH_STATUS_CHANGED_EVENT, applied.event);
        return applied.result;
    }

    private async apply(manager: EntityManager, dispatchId: number, dto: CancelDispatchDto, userId: number, type: string, now: Date): Promise<Applied> {
        // The complaint case comes first in the lock order (ST-299.3), so it is checked before the batch and the dispatch are locked.
        if (type === RETURN_PICKUP_TYPE) await this.assertNotAnApprovedRma(manager, dispatchId);
        const { dispatch, batch } = await this.locks.lock(manager, dispatchId);
        if (dispatch.type !== type) throw new DispatchTypeNotSupportedException(dispatch.type, type);
        if (!isCancellableByCoordinator(dispatch.status, type)) {
            throw new DispatchCancelNotAllowedException(dispatch.status, cancellableStatusesOf(type));
        }

        let exit: BatchExitResult | null = null;
        if (batch && (leavesBatchWhenCancelled(dispatch.status) || leavesBatchBeforeStart(dispatch.status, batch.status))) {
            exit = await this.batchExit.leave(manager, batch, dispatchId, {
                actorUserId: userId,
                reason: dto.reason,
                metadata: { cause: 'coordinator_cancelled', reasonCode: COORDINATOR_CANCELLED_REASON_CODE },
            });
        }

        // A return pickup's cancellation goes to Inventory in its own topic (ST-308.4); the generic one stays for deliveries.
        if (type === RETURN_PICKUP_TYPE) {
            await this.returnPickups.publishStatus(manager, {
                pickupDispatchId: dispatchId, status: 'cancelled', changedAt: now, reasonCode: COORDINATOR_CANCEL_REQUEST_REASON_CODE,
            });
        }

        const outboundRecordVersion = PUBLISHES_CANCELLATION_TYPES.includes(type)
            ? await this.publication.publish(manager, {
                dispatchId,
                status: DispatchStatusEnum.CANCELLED,
                previousStatus: dispatch.status,
                occurredAt: now,
                reasonCode: COORDINATOR_CANCELLED_REASON_CODE,
            })
            : null;

        const [updatedRows]: [{ version: number; updated_at: Date }[], number] = await manager.query(
            `UPDATE dispatches
                SET dispatch_status_id = (SELECT dispatch_status_id FROM dispatch_statuses WHERE name = $2),
                    closed_at = $3::timestamptz, updated_at = NOW()
              WHERE dispatch_id = $1
              RETURNING version, updated_at`,
            [dispatchId, DispatchStatusEnum.CANCELLED, now],
        );

        await recordPromiseCancellation(manager, { dispatchId, source: 'coordinator_cancellation', occurredAt: now, actorUserId: userId });

        await this.dispatchEvents.create({
            dispatchId,
            eventType: 'status_changed',
            detail: `${dispatch.status} -> ${DispatchStatusEnum.CANCELLED}`,
            actorUserId: userId,
            actorType: 'user',
            reason: dto.reason,
            metadata: {
                previousStatus: dispatch.status,
                status: DispatchStatusEnum.CANCELLED,
                version: updatedRows[0].version,
                reasonCode: COORDINATOR_CANCELLED_REASON_CODE,
                routeBatchId: exit ? null : batch?.id ?? null,
                ...(exit && { fromBatchId: exit.batchId, batchStatusBefore: exit.batchStatusBefore, batchStatusAfter: exit.batchStatusAfter, batchVersion: exit.batchVersion }),
                ...(outboundRecordVersion !== null && { outboundRecordVersion }),
            },
            occurredAt: now,
        }, { manager });
        await this.orderEvents.recordForDispatch(dispatchId, {
            actor: { id: userId },
            action: ORDER_DISPATCH_ACTIONS.CANCELLED,
            // The dispatch already left its batch (route_batch_id is NULL now): the history keeps the one it left.
            routeBatchId: batch?.id ?? null,
            previousStatus: dispatch.status,
            newStatus: DispatchStatusEnum.CANCELLED,
            detail: { reasonCode: COORDINATOR_CANCELLED_REASON_CODE },
            occurredAt: now,
        }, { manager });

        // After leaving the batch, `leave` already evaluated the closing of a batch in execution.
        const routeBatchClosed = exit
            ? exit.closed
            : batch
                ? await this.closing.closeIfComplete(manager, batch.id, { dispatchId, dispatchStatus: DispatchStatusEnum.CANCELLED, cause: 'dispatch_cancelled_by_coordinator' })
                : false;

        return {
            result: {
                dispatchId,
                status: DispatchStatusEnum.CANCELLED,
                previousStatus: dispatch.status,
                closedAt: now.toISOString(),
                reasonCode: COORDINATOR_CANCELLED_REASON_CODE,
                routeBatchId: exit ? null : batch?.id ?? null,
                routeBatchClosed,
            },
            event: {
                dispatchId,
                status: DispatchStatusEnum.CANCELLED,
                previousStatus: dispatch.status,
                version: updatedRows[0].version,
                updatedAt: new Date(updatedRows[0].updated_at).toISOString(),
            },
        };
    }

    /**
     * An RMA that Inventory approved for a complaint is not the coordinator's to cancel: Inventory decides (ST-308.4). The case is read
     * `FOR SHARE`, so an approval or a cancellation request cannot slip in between this check and the cancellation.
     */
    private async assertNotAnApprovedRma(manager: EntityManager, dispatchId: number): Promise<void> {
        const rows: unknown[] = await manager.query(
            `SELECT 1
               FROM delivery_complaint_cases c
               JOIN dispatches d ON d.source_order_ref = c.rma_id
              WHERE d.dispatch_id = $1 AND c.authorization_status IN ('approved', 'cancel_pending')
                FOR SHARE OF c`,
            [dispatchId],
        );
        if (rows.length > 0) throw new RmaCancellationRequiresInventoryException();
    }

    /**
     * Cancels the return pickup of an RMA because **Inventory confirmed the cancellation** (`inventory.return.cancelled`, ST-308.4),
     * inside the transaction of the consumer, which already holds the complaint case (case first, then batch, then dispatch: the
     * order everything else uses). It is not an action of the coordinator, so it has no actor, no 409 and no list of allowed states
     * of its own: Inventory already decided, so Despachos cancels everything the driver has **not collected yet** and alerts for what
     * he has, or is doing right now.
     * - `pickup_scheduled`, `address_review`, `in_planning`, `assigned`, `out_for_delivery`, `incident` and `not_delivered` are
     *   cancelled. A stop in a batch that has not left yet leaves it first (`BatchExitService`, which empties and cancels a provisional
     *   batch). A stop in a batch already on the street stays linked to it (the history takes the driver and the vehicle from it) and the
     *   batch is closed if nothing is left open in it (`RouteBatchClosingService`), as when the coordinator cancels such a stop.
     * - `in_transit` (the driver is at the customer's door), `picked_up_in_transit` and the finished ones are **not** touched:
     *   `attention_required` (the caller alerts the coordinator).
     * - Already `cancelled`: `already_cancelled`, nothing is written.
     * It tells Inventory the pickup is `cancelled` (`status_changed`) in the same transaction. A dispatch that is not a return pickup
     * is refused (409 `DISPATCH_TYPE_NOT_SUPPORTED`).
     */
    async cancelByInventory(manager: EntityManager, dispatchId: number, input: InventoryCancellationInput): Promise<InventoryCancelOutcome> {
        // The real `cancelledAt` stays in the audit event (the reporting views read it); only the closing time and the message to
        // Inventory use an instant that is plausible on our clock.
        const closedAt = plausibleOrNow(input.occurredAt);
        const { dispatch, batch } = await this.locks.lock(manager, dispatchId);
        if (dispatch.type !== RETURN_PICKUP_TYPE) throw new DispatchTypeNotSupportedException(dispatch.type, RETURN_PICKUP_TYPE);
        if (dispatch.status === DispatchStatusEnum.CANCELLED) return { kind: 'already_cancelled', dispatchId };

        // What the driver has not collected yet is cancelled; the one at the door or past it is left to the coordinator.
        if (!INVENTORY_CANCELLABLE_PICKUP_STATUSES.includes(dispatch.status)) return { kind: 'attention_required', dispatchId, status: dispatch.status };

        // A stop leaves its batch only while the batch has not left yet; in a route on the street it stays linked (history).
        const leavesBatch = batch !== null && NOT_STARTED_BATCH_STATUSES.includes(batch.status)
            && (leavesBatchWhenCancelled(dispatch.status) || dispatch.status === DispatchStatusEnum.ASSIGNED);
        const exit = batch !== null && leavesBatch
            ? await this.batchExit.leave(manager, batch, dispatchId, {
                actorUserId: null,
                reason: 'Inventory confirmed the cancellation of the RMA',
                metadata: { cause: 'inventory_cancelled', reasonCode: input.reasonCode },
            })
            : null;

        await this.returnPickups.publishStatus(manager, {
            pickupDispatchId: dispatchId, status: 'cancelled', changedAt: closedAt, reasonCode: input.reasonCode,
        });

        const [updatedRows]: [{ version: number; updated_at: Date }[], number] = await manager.query(
            `UPDATE dispatches
                SET dispatch_status_id = (SELECT dispatch_status_id FROM dispatch_statuses WHERE name = $2),
                    closed_at = $3::timestamptz, updated_at = NOW()
              WHERE dispatch_id = $1
              RETURNING version, updated_at`,
            [dispatchId, DispatchStatusEnum.CANCELLED, closedAt],
        );

        await this.dispatchEvents.create({
            dispatchId,
            eventType: 'cancelled_from_rma',
            detail: `${dispatch.status} -> ${DispatchStatusEnum.CANCELLED}`,
            actorType: 'system',
            reason: 'Inventory confirmed the cancellation of the RMA',
            metadata: {
                source: 'inventory',
                rmaId: input.rmaId,
                previousStatus: dispatch.status,
                status: DispatchStatusEnum.CANCELLED,
                version: updatedRows[0].version,
                reasonCode: input.reasonCode,
                recordVersion: input.recordVersion,
                cancelledAt: input.occurredAt.toISOString(),
                cancellationRequestId: input.cancellationRequestId ?? null,
                routeBatchId: exit ? null : batch?.id ?? null,
                ...(exit && { fromBatchId: exit.batchId, batchStatusBefore: exit.batchStatusBefore, batchStatusAfter: exit.batchStatusAfter, batchVersion: exit.batchVersion }),
            },
            occurredAt: input.occurredAt,
        }, { manager });
        await this.orderEvents.recordForDispatch(dispatchId, {
            action: ORDER_DISPATCH_ACTIONS.CANCELLED,
            // A stop that left its batch has route_batch_id NULL now: the history keeps the one it left (or the one it stays in).
            routeBatchId: batch?.id ?? null,
            previousStatus: dispatch.status,
            newStatus: DispatchStatusEnum.CANCELLED,
            detail: { reasonCode: input.reasonCode, source: 'inventory' },
            occurredAt: input.occurredAt,
        }, { manager });

        // A stop that stays in a route on the street may have been the last open one: close the batch like the coordinator's cancellation.
        if (batch !== null && exit === null) {
            await this.closing.closeIfComplete(manager, batch.id, { dispatchId, dispatchStatus: DispatchStatusEnum.CANCELLED, cause: 'dispatch_cancelled_by_inventory' });
        }

        return { kind: 'cancelled', dispatchId, previousStatus: dispatch.status, version: updatedRows[0].version };
    }
}

const RETURN_PICKUP_TYPE = 'warehouse_return_pickup';

/**
 * The `cancelledAt` of Inventory is the instant of its own clock: it closes the dispatch and goes into the message to Inventory, so
 * one that is in the future or more than 30 days old (the window of the other external timestamps) is replaced by now instead of
 * being stored as the closing time. The message itself is never rejected for it.
 */
export function plausibleOrNow(instant: Date, now: Date = new Date()): Date {
    try {
        assertPlausibleIncidentTime(instant, now);
        return instant;
    } catch {
        return now;
    }
}

/**
 * States of a return pickup that Inventory's confirmation cancels on its own: everything the driver has not collected yet and is not
 * doing right now (`in_transit` is the driver at the customer's door). A failed pickup (`incident`, `not_delivered`) is here too: it
 * is the case the HU describes, a pickup that failed and whose cancellation is asked for.
 */
const INVENTORY_CANCELLABLE_PICKUP_STATUSES: readonly string[] = [
    DispatchStatusEnum.PICKUP_SCHEDULED,
    DispatchStatusEnum.ADDRESS_REVIEW,
    DispatchStatusEnum.IN_PLANNING,
    DispatchStatusEnum.ASSIGNED,
    DispatchStatusEnum.OUT_FOR_DELIVERY,
    DispatchStatusEnum.INCIDENT,
    DispatchStatusEnum.NOT_DELIVERED,
];

export interface InventoryCancellationInput {
    /** The RMA, kept in the audit event (the reporting views of the database read it). */
    rmaId: string;
    /** `reasonCode` of `inventory.return.cancelled`. */
    reasonCode: string;
    /** `cancelledAt` of the message. */
    occurredAt: Date;
    /** `recordVersion` of the message (the RMA's sequence), kept in the audit event. */
    recordVersion: number;
    cancellationRequestId?: string | null;
}

export type InventoryCancelOutcome =
    | { kind: 'cancelled'; dispatchId: number; previousStatus: string; version: number }
    | { kind: 'attention_required'; dispatchId: number; status: string }
    | { kind: 'already_cancelled'; dispatchId: number };
