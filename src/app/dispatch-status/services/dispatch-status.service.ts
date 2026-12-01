import { ForbiddenException, Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { DispatchEventsService } from '../../../modules/dispatch/dispatch-events/services/dispatch-events.service.js';
import { OrderDispatchEventsService } from '../../../modules/audit/order-dispatch-events/services/order-dispatch-events.service.js';
import { ORDER_DISPATCH_ACTIONS, type OrderDispatchAction } from '../../../modules/audit/order-dispatch-events/domain/order-dispatch-event-actions.js';
import { DeliveryEvidencesService } from '../../../modules/dispatch/delivery-evidences/services/delivery-evidences.service.js';
import { DispatchNotFoundException } from '../../../modules/dispatch/dispatches/exceptions/dispatch-not-found.exception.js';
import { FINAL_STATUSES } from '../../../modules/dispatch/dispatches/services/dispatches.service.js';
import { isTerminalDispatchStatus } from '../../../modules/dispatch/dispatches/utils/terminal-statuses.js';
import { DispatchStatusEnum } from '../../../shared/enums/dispatch-status.enum.js';
import { assertDeliveryEvidence } from '../domain/delivery-evidence-policy.js';
import type { DeliveryEvidenceRefDto } from '../dto/delivery-evidence-ref.dto.js';
import { DispatchStatusConflictException } from '../exceptions/dispatch-status-conflict.exception.js';
import { DispatchStatusResponseDto } from '../dto/dispatch-status-response.dto.js';
import { UpdateDispatchStatusDto } from '../dto/update-dispatch-status.dto.js';
import { assertDriverDispatchTransition } from '../domain/dispatch-status-transition.js';
import { DISPATCH_STATUS_CHANGED_EVENT, DispatchStatusChangedEvent } from '../dispatch-status-changed.event.js';
import { ComplaintReturnUpdatesService } from '../../../modules/dispatch/complaint-cases/services/complaint-return-updates.service.js';
import { ReturnPickupPublicationService } from '../../../modules/dispatch/return-pickup-publication/return-pickup-publication.service.js';
import { DispatchStatusPublicationService } from '../../../modules/dispatch/dispatch-status-publication/dispatch-status-publication.service.js';
import { RouteBatchClosingService } from '../../route-batch-closing/services/route-batch-closing.service.js';
import { PUBLISHED_DELIVERY_OUTCOME_STATUSES } from '../../../modules/dispatch/dispatch-status-publication/dispatch-status-message.js';

interface DispatchRow {
    id: number;
    route_batch_id: number | null;
    status: string;
    dispatch_type: string;
    evidence_policy: string;
    version: number;
    updated_at: Date;
}

interface RouteBatchRow {
    id: number;
    driver_id: number | null;
    status: string;
}

interface IdempotencyRow {
    dispatchId: number;
    eventType: string;
    createdAt: Date;
    metadata: Record<string, unknown> | null;
}

interface LatestEventRow {
    created_at: Date;
}

interface TransitionResult {
    response: DispatchStatusResponseDto;
    event?: DispatchStatusChangedEvent;
}

/** The driver transitions that leave a business event: leaving for the stop and the delivery outcome (ST-69.2). */
function orderEventAction(status: string): OrderDispatchAction | null {
    if (status === DispatchStatusEnum.IN_TRANSIT) return ORDER_DISPATCH_ACTIONS.DEPARTED;
    if (status === DispatchStatusEnum.DELIVERED || status === DispatchStatusEnum.NOT_DELIVERED) return ORDER_DISPATCH_ACTIONS.DELIVERY_RESULT;
    return null;
}

const RETURN_PICKUP_TYPE = 'warehouse_return_pickup';
const MAX_FUTURE_MS = 60 * 60 * 1000;
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

@Injectable()
export class DispatchStatusService {
    constructor(
        @InjectDataSource() private readonly dataSource: DataSource,
        private readonly dispatchEvents: DispatchEventsService,
        private readonly deliveryEvidences: DeliveryEvidencesService,
        private readonly events: EventEmitter2,
        private readonly statusPublication: DispatchStatusPublicationService,
        private readonly batchClosing: RouteBatchClosingService,
        private readonly orderEvents: OrderDispatchEventsService,
        private readonly complaintUpdates: ComplaintReturnUpdatesService,
        private readonly returnPickups: ReturnPickupPublicationService,
    ) {}

    async update(dispatchId: number, dto: UpdateDispatchStatusDto, driverId: number): Promise<DispatchStatusResponseDto> {
        const result = await this.dataSource.transaction(async (manager) => this.applyTransition(manager, dispatchId, dto, driverId));

        // Downstream publication and socket notifications must never observe a transition that later rolls back.
        if (result.event) this.events.emit(DISPATCH_STATUS_CHANGED_EVENT, result.event);
        return result.response;
    }

    private async applyTransition(manager: EntityManager, dispatchId: number, dto: UpdateDispatchStatusDto, driverId: number): Promise<TransitionResult> {
        const [identity]: { route_batch_id: number | null; dispatch_type: string }[] = await manager.query(
            `SELECT d.route_batch_id, t.name AS dispatch_type
               FROM dispatches d JOIN dispatch_types t ON t.dispatch_type_id = d.dispatch_type_id
              WHERE d.dispatch_id = $1`,
            [dispatchId],
        );
        if (!identity) throw new DispatchNotFoundException();
        if (identity.route_batch_id === null) throw new ForbiddenException({ message: 'Dispatch is not assigned to your route.', error: 'INSUFFICIENT_PERMISSIONS' });

        // ST-299.3: the case of the RMA of a return pickup is locked before the batch and the dispatch (the order of the
        // consumers of ST-308.3), so a failed pickup can be told to CRM without risking a deadlock. Only that outcome needs it: no
        // other status change of a pickup, and no other dispatch, takes the lock (null).
        const reportsFailure = identity.dispatch_type === RETURN_PICKUP_TYPE && dto.status === DispatchStatusEnum.NOT_DELIVERED;
        const complaint = reportsFailure ? await this.complaintUpdates.lockCaseOfPickup(manager, dispatchId) : null;

        // Locking the batch serializes transitions across its stops, so two concurrent requests
        // cannot make two dispatches `in_transit` at the same time.
        const [batch]: RouteBatchRow[] = await manager.query(
            `SELECT route_batch_id AS id, driver_id, status
               FROM route_batches WHERE route_batch_id = $1 FOR UPDATE`,
            [identity.route_batch_id],
        );
        const [dispatch]: DispatchRow[] = await manager.query(
            `SELECT d.dispatch_id AS id, d.route_batch_id, ds.name AS status, t.name AS dispatch_type,
                    d.evidence_policy, d.version, d.updated_at
               FROM dispatches d
               JOIN dispatch_statuses ds ON ds.dispatch_status_id = d.dispatch_status_id
               JOIN dispatch_types t ON t.dispatch_type_id = d.dispatch_type_id
              WHERE d.dispatch_id = $1
              FOR UPDATE OF d`,
            [dispatchId],
        );
        if (!dispatch) throw new DispatchNotFoundException();
        if (!batch || batch.driver_id !== driverId || dispatch.route_batch_id !== batch.id) {
            throw new ForbiddenException({ message: 'Dispatch is not assigned to your route.', error: 'INSUFFICIENT_PERMISSIONS' });
        }

        // Resolve retries after authorization but before mutable workflow/time guards. A successful
        // event may have closed the batch, and its original occurredAt may now be outside the window.
        const previous: IdempotencyRow | null = await this.dispatchEvents.findByClientEventId(dto.eventId, { manager });
        if (previous) {
            if (previous.dispatchId !== dispatchId || previous.eventType !== 'status_changed') {
                throw new DispatchStatusConflictException('EVENT_ID_ALREADY_USED', 'This eventId was already used for another event.');
            }
            return {
                response: {
                    dispatchId,
                    status: dispatch.status as DispatchStatusResponseDto['status'],
                    previousStatus: String(previous.metadata?.previousStatus ?? dispatch.status),
                    version: dispatch.version,
                    updatedAt: dispatch.updated_at,
                },
            };
        }

        this.assertPlausibleTime(dto.occurredAt);
        if (batch.status !== 'in_execution') {
            throw new DispatchStatusConflictException('ROUTE_BATCH_NOT_IN_EXECUTION', 'The route batch must be in execution before a driver can change a dispatch status.');
        }

        if (FINAL_STATUSES.includes(dispatch.status)) {
            throw new DispatchStatusConflictException('DISPATCH_STATUS_TERMINAL', `The dispatch is already ${dispatch.status} and cannot change status.`);
        }
        assertDriverDispatchTransition(dispatch.status, dto.status);
        // A customer pickup is collected (`return-pickup`), never delivered (ST-80.2).
        if (dto.status === DispatchStatusEnum.DELIVERED && dispatch.dispatch_type === 'warehouse_return_pickup') {
            throw new DispatchStatusConflictException('DELIVERED_NOT_ALLOWED_FOR_PICKUP', 'A return pickup cannot be marked as delivered; register the collection instead.');
        }

        const latestEvents: LatestEventRow[] = await manager.query(
            `SELECT created_at
               FROM dispatch_events
              WHERE dispatch_id = $1 AND event_type = 'status_changed'
              ORDER BY created_at DESC, dispatch_event_id DESC
              LIMIT 1`,
            [dispatchId],
        );
        if (latestEvents[0] && new Date(dto.occurredAt).getTime() < new Date(latestEvents[0].created_at).getTime()) {
            throw new DispatchStatusConflictException('DISPATCH_STATUS_EVENT_OUT_OF_ORDER', 'This event is older than the last recorded status change.');
        }

        if (dto.status === DispatchStatusEnum.IN_TRANSIT) {
            const [active]: { dispatch_id: number }[] = await manager.query(
                `SELECT d.dispatch_id
                   FROM dispatches d
                   JOIN dispatch_statuses ds ON ds.dispatch_status_id = d.dispatch_status_id
                  WHERE d.route_batch_id = $1 AND d.dispatch_id <> $2 AND ds.name = $3
                  LIMIT 1`,
                [batch.id, dispatchId, DispatchStatusEnum.IN_TRANSIT],
            );
            if (active) {
                throw new DispatchStatusConflictException('ANOTHER_DISPATCH_IN_TRANSIT', 'Another dispatch on this route is already in transit.');
            }
        }

        // ST-304.2: the app presents the evidence it registered (a reference, never bytes or an OTP code). It is read inside
        // this transaction, under the dispatch lock, and must belong to this dispatch, match its policy and be complete.
        let deliveredEvidence: DeliveryEvidenceRefDto | undefined;
        if (dto.status === DispatchStatusEnum.DELIVERED) {
            const stored = dto.evidence ? await this.deliveryEvidences.findById(dto.evidence.evidenceId, { manager }) : null;
            assertDeliveryEvidence({ dispatchId, policy: dispatch.evidence_policy, reference: dto.evidence, stored });
            deliveredEvidence = dto.evidence;
        }

        const [target]: { dispatch_status_id: number }[] = await manager.query(
            'SELECT dispatch_status_id FROM dispatch_statuses WHERE name = $1',
            [dto.status],
        );
        if (!target) throw new DispatchStatusConflictException('DISPATCH_STATUS_UNKNOWN', `Status ${dto.status} is not configured.`);

        // The closing time is when it happened on the device (the app may sync late), not when it arrives (ST-55.2).
        const occurredAt = new Date(dto.occurredAt);
        const [updated]: { updated_at: Date }[] = await manager.query(
            `WITH updated AS (
                UPDATE dispatches
                   SET dispatch_status_id = $1, updated_at = now(), closed_at = $3::timestamptz
                 WHERE dispatch_id = $2
                 RETURNING updated_at
             )
             SELECT updated_at FROM updated`,
            [target.dispatch_status_id, dispatchId, isTerminalDispatchStatus(dto.status) ? occurredAt : null],
        );
        // A return pickup the driver could not complete (`not_delivered`): Inventory and CRM hear it once, in this same transaction. The
        // reason is the code of the latest incident of the pickup, or a generic one when none has reached Dispatch yet. Inventory is
        // told whether or not the RMA came from a complaint (ST-308.4); CRM only when it did.
        if (reportsFailure) {
            const reasonCode = await this.complaintUpdates.pickupFailureReason(manager, dispatchId);
            await this.returnPickups.publishStatus(manager, { pickupDispatchId: dispatchId, status: 'pickup_failed', changedAt: occurredAt, reasonCode });
            if (complaint) await this.complaintUpdates.notify(manager, complaint, 'pickup_failed', occurredAt, { pickupDispatchId: dispatchId, reasonCode });
        }
        const outboundRecordVersion = dispatch.status === dto.status || !PUBLISHED_DELIVERY_OUTCOME_STATUSES.includes(dto.status)
            ? null
            : await this.statusPublication.publish(manager, {
                dispatchId,
                status: dto.status,
                previousStatus: dispatch.status,
                occurredAt,
            });
        await this.dispatchEvents.create({
            dispatchId,
            eventType: 'status_changed',
            detail: `${dispatch.status} -> ${dto.status}`,
            clientEventId: dto.eventId,
            actorUserId: driverId,
            actorType: 'user',
            reason: 'Driver updated dispatch status',
            metadata: {
                previousStatus: dispatch.status,
                status: dto.status,
                version: dispatch.version,
                occurredAt: dto.occurredAt,
                ...(outboundRecordVersion !== null && { outboundRecordVersion }),
                ...(deliveredEvidence && { evidenceId: deliveredEvidence.evidenceId, evidenceType: deliveredEvidence.type }),
                lat: dto.lat,
                lng: dto.lng,
                accuracy: dto.accuracy,
            },
            occurredAt,
        }, { manager });
        const action = orderEventAction(dto.status);
        if (action) {
            await this.orderEvents.recordForDispatch(dispatchId, {
                actor: { id: driverId, role: 'driver' },
                action,
                previousStatus: dispatch.status,
                newStatus: dto.status,
                detail: { clientEventId: dto.eventId, ...(dto.status === DispatchStatusEnum.IN_TRANSIT && { scope: 'stop' }) },
                occurredAt,
            }, { manager });
        }

        await this.batchClosing.closeIfComplete(manager, batch.id, { dispatchId, dispatchStatus: dto.status });

        const event: DispatchStatusChangedEvent = {
            dispatchId,
            status: dto.status,
            previousStatus: dispatch.status,
            version: dispatch.version,
            updatedAt: new Date(updated.updated_at).toISOString(),
        };
        return {
            response: { dispatchId, status: dto.status, previousStatus: dispatch.status, version: dispatch.version, updatedAt: updated.updated_at },
            event,
        };
    }

    private assertPlausibleTime(occurredAt: string): void {
        const timestamp = new Date(occurredAt).getTime();
        const now = Date.now();
        if (timestamp > now + MAX_FUTURE_MS || timestamp < now - MAX_AGE_MS) {
            throw new DispatchStatusConflictException('DISPATCH_STATUS_EVENT_TIME_INVALID', 'occurredAt is in the future or more than 30 days old. Check the device clock.');
        }
    }
}
