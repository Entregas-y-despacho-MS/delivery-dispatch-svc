import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { DispatchEventsService } from '../../modules/dispatch/dispatch-events/services/dispatch-events.service.js';
import { ReturnPickupPublicationService } from '../../modules/dispatch/return-pickup-publication/return-pickup-publication.service.js';
import { DispatchStatusEnum } from '../../shared/enums/dispatch-status.enum.js';
import { DispatchTypeNotSupportedException, DispatchCancelNotAllowedException, RmaCancellationNotRequestableException } from '../dispatch-reschedule/exceptions/index.js';
import { COORDINATOR_CANCEL_REQUEST_REASON_CODE } from '../dispatch-reschedule/services/dispatch-cancel.service.js';
import { DispatchLockService } from '../dispatch-reschedule/services/dispatch-lock.service.js';
import { DispatchNotFoundException } from '../../modules/dispatch/dispatches/exceptions/dispatch-not-found.exception.js';
import type { CancelPickupOrderDto } from './dto/cancel-pickup-order.dto.js';
import { PickupCancellationRequestDto } from './dto/pickup-cancellation-request.dto.js';

const RETURN_PICKUP_TYPE = 'warehouse_return_pickup';

/**
 * Inventory can be asked while the driver has not collected the pickup: before the route (`pickup_scheduled`, `address_review`,
 * `in_planning`, `assigned`), on his way (`out_for_delivery`) or after it failed (`incident`, `not_delivered`: the case the HU
 * describes, a failed pickup whose cancellation is asked for). They are the states `cancelByInventory` cancels when Inventory confirms.
 */
const REQUESTABLE_STATUSES: readonly string[] = [
    DispatchStatusEnum.PICKUP_SCHEDULED,
    DispatchStatusEnum.ADDRESS_REVIEW,
    DispatchStatusEnum.IN_PLANNING,
    DispatchStatusEnum.ASSIGNED,
    DispatchStatusEnum.OUT_FOR_DELIVERY,
    DispatchStatusEnum.INCIDENT,
    DispatchStatusEnum.NOT_DELIVERED,
];

interface CaseRow {
    delivery_complaint_case_id: number;
    crm_case_id: string;
    dispatch_id: number;
    authorization_request_id: string;
    rma_id: string;
    authorization_status: 'approved' | 'cancel_pending';
    cancellation_request_id: string | null;
    cancellation_requested_at: Date | null;
    cancellation_reason_code: string | null;
}

/**
 * ST-308.4 (ES-308, RF-U22) — the coordinator asks Inventory to cancel the RMA of a pickup order. Despachos does not cancel an RMA
 * that Inventory approved: it publishes `dispatch.return_authorization.cancel_requested`, the case stays `cancel_pending` and the
 * pickup keeps its status until `inventory.return.cancelled` arrives (`RmaCancelledConsumer`).
 *
 * One transaction, with the lock order of the whole system (the complaint case, then the batch, then the dispatch): the request is
 * queued in the outbox and the case is marked in the same commit, so a broker failure never blocks the coordinator and a rollback
 * leaves neither a request nor a `cancel_pending` case. Asking twice answers the first request and sends nothing more.
 * A pickup that is not the one of an approved RMA of a complaint (a manual one, or an RMA without a case) is cancelled directly.
 */
@Injectable()
export class PickupCancellationRequestService {
    constructor(
        @InjectDataSource() private readonly dataSource: DataSource,
        private readonly locks: DispatchLockService,
        private readonly returnPickups: ReturnPickupPublicationService,
        private readonly dispatchEvents: DispatchEventsService,
    ) {}

    async request(dispatchId: number, dto: CancelPickupOrderDto, userId: number, now: Date = new Date()): Promise<PickupCancellationRequestDto> {
        return await this.dataSource.transaction(async (manager) => await this.apply(manager, dispatchId, dto, userId, now));
    }

    private async apply(manager: EntityManager, dispatchId: number, dto: CancelPickupOrderDto, userId: number, now: Date): Promise<PickupCancellationRequestDto> {
        const [pre]: { rma_id: string; type: string }[] = await manager.query(
            `SELECT d.source_order_ref AS rma_id, t.name AS type
               FROM dispatches d JOIN dispatch_types t ON t.dispatch_type_id = d.dispatch_type_id
              WHERE d.dispatch_id = $1`,
            [dispatchId],
        );
        if (!pre) throw new DispatchNotFoundException();
        if (pre.type !== RETURN_PICKUP_TYPE) throw new DispatchTypeNotSupportedException(pre.type, RETURN_PICKUP_TYPE);

        const [complaint]: CaseRow[] = await manager.query(
            `SELECT delivery_complaint_case_id, crm_case_id, dispatch_id, authorization_request_id, rma_id, authorization_status,
                    cancellation_request_id, cancellation_requested_at, cancellation_reason_code
               FROM delivery_complaint_cases
              WHERE rma_id = $1 AND authorization_status IN ('approved', 'cancel_pending')
                FOR UPDATE`,
            [pre.rma_id],
        );
        if (!complaint) throw new RmaCancellationNotRequestableException();

        const { dispatch } = await this.locks.lock(manager, dispatchId);
        if (complaint.authorization_status === 'cancel_pending') {
            return this.answer(dispatchId, dispatch.status, complaint as CaseRow & { cancellation_request_id: string; cancellation_requested_at: Date; cancellation_reason_code: string }, true);
        }
        if (!REQUESTABLE_STATUSES.includes(dispatch.status)) throw new DispatchCancelNotAllowedException(dispatch.status, REQUESTABLE_STATUSES);

        const request = await this.returnPickups.publishCancelRequested(manager, {
            complaint: {
                authorizationRequestId: complaint.authorization_request_id,
                complaintId: complaint.delivery_complaint_case_id,
                crmCaseId: complaint.crm_case_id,
                dispatchId: complaint.dispatch_id,
                rmaId: complaint.rma_id,
            },
            pickupDispatchId: dispatchId,
            reasonCode: COORDINATOR_CANCEL_REQUEST_REASON_CODE,
            requestedAt: now,
        });
        await manager.query(
            `UPDATE delivery_complaint_cases
                SET authorization_status = 'cancel_pending', cancellation_request_id = $2, cancellation_requested_at = $3,
                    cancellation_reason_code = $4, cancellation_record_version = $5
              WHERE delivery_complaint_case_id = $1`,
            [complaint.delivery_complaint_case_id, request.cancellationRequestId, now, COORDINATOR_CANCEL_REQUEST_REASON_CODE, request.recordVersion],
        );
        await this.dispatchEvents.create({
            dispatchId,
            eventType: 'cancel_requested',
            detail: `Cancellation of RMA ${complaint.rma_id} asked of Inventory`,
            actorUserId: userId,
            actorType: 'user',
            reason: dto.reason,
            metadata: {
                cancellationRequestId: request.cancellationRequestId,
                reasonCode: COORDINATOR_CANCEL_REQUEST_REASON_CODE,
                rmaId: complaint.rma_id,
                complaintId: complaint.delivery_complaint_case_id,
                status: dispatch.status,
            },
            occurredAt: now,
        }, { manager });

        return {
            dispatchId,
            cancellationStatus: 'cancel_pending',
            pickupStatus: dispatch.status,
            cancellationRequestId: request.cancellationRequestId,
            reasonCode: COORDINATOR_CANCEL_REQUEST_REASON_CODE,
            requestedAt: now.toISOString(),
            alreadyRequested: false,
        };
    }

    private answer(
        dispatchId: number,
        pickupStatus: string,
        complaint: CaseRow & { cancellation_request_id: string; cancellation_requested_at: Date; cancellation_reason_code: string },
        alreadyRequested: boolean,
    ): PickupCancellationRequestDto {
        return {
            dispatchId,
            cancellationStatus: 'cancel_pending',
            pickupStatus,
            cancellationRequestId: complaint.cancellation_request_id,
            reasonCode: complaint.cancellation_reason_code,
            requestedAt: new Date(complaint.cancellation_requested_at).toISOString(),
            alreadyRequested,
        };
    }
}
