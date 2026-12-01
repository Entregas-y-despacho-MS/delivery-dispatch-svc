import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { buildEnvelope } from '../../../plugins/messaging/envelope/message-envelope.js';
import { generateMessageId } from '../../../plugins/messaging/envelope/uuid-v7.js';
import { OutboxService } from '../../messaging/outbound-messages/services/outbox.service.js';
import {
    cancelRequestedData,
    RETURN_AUTHORIZATION_CANCEL_REQUESTED_TOPIC,
    RETURN_PICKUP_EXCEPTION_REPORTED_TOPIC,
    RETURN_PICKUP_STATUS_CHANGED_TOPIC,
    returnPickupExceptionData,
    returnPickupMessageId,
    returnPickupStatusData,
    type ReturnPickupComplaintRefs,
    type ReturnPickupExceptionItem,
    type ReturnPickupNextStep,
    type ReturnPickupStatus,
} from './return-pickup-message.js';

const RETURN_PICKUP_TYPE = 'warehouse_return_pickup';
/** A pickup registered by hand has no RMA: its `source_order_ref` is `MANUAL-…` and Inventory has nothing to correlate it with. */
const MANUAL_REF_PREFIX = 'MANUAL-';

interface IdentityRow {
    rma_id: string;
    complaint_id: number | null;
    crm_case_id: string | null;
    claimed_dispatch_id: number | null;
    authorization_request_id: string | null;
}

interface ReturnPickupIdentity {
    rmaId: string;
    complaint?: ReturnPickupComplaintRefs;
}

export interface PublishReturnPickupStatusInput {
    pickupDispatchId: number;
    status: ReturnPickupStatus;
    /** Instant of the fact (the device's, when the driver reported it). */
    changedAt: Date;
    /** Mandatory in `pickup_failed` and `cancelled`. */
    reasonCode?: string;
}

export interface PublishReturnPickupExceptionInput {
    pickupDispatchId: number;
    incidentId: string;
    reasonCode: string;
    items: ReturnPickupExceptionItem[];
    evidenceRefs?: string[];
    nextStep: ReturnPickupNextStep;
    reportedAt: Date;
}

export interface PublishCancelRequestedInput {
    /** The complaint case of the approved RMA, already locked by the caller. */
    complaint: ReturnPickupComplaintRefs & { rmaId: string };
    pickupDispatchId?: number;
    reasonCode: string;
    requestedAt: Date;
}

/**
 * ST-308.4 (ES-308) — queues, in the outbox and in the transaction of the change they report, what Despachos tells Inventory about
 * a return pickup: `dispatch.return_pickup.status_changed`, `dispatch.return_pickup.exception_reported` and
 * `dispatch.return_authorization.cancel_requested`. Publishing happens later, in the outbox publisher, so a broker failure never
 * blocks the driver or the coordinator, and a message that cannot be queued (it does not fit its contract) rolls the change back.
 *
 * `recordVersion` of the first two is one sequence per pickup (`dispatches.return_pickup_record_version`), raised with a single
 * `UPDATE … RETURNING` in the caller's transaction: two changes get consecutive versions in the order they commit, and a rollback
 * takes the version back with it.
 *
 * It reads the complaint case (to correlate the message with the same complaint, RMA and pickup) but never locks it: only
 * columns that do not change once the RMA is linked are read. **Lock order for callers: the complaint case first, then the
 * pickup** (ST-299.3); this service only touches the pickup row, after the caller holds both.
 *
 * A pickup that does not come from an RMA (registered by hand) is not told to Inventory: the methods answer `null`.
 */
@Injectable()
export class ReturnPickupPublicationService {
    constructor(private readonly outbox: OutboxService) {}

    /** Queues `status_changed`; answers the `recordVersion`, or `null` when the pickup has no RMA to report. */
    async publishStatus(manager: EntityManager, input: PublishReturnPickupStatusInput): Promise<number | null> {
        const identity = await this.identityOf(manager, input.pickupDispatchId);
        if (!identity) return null;
        const recordVersion = await this.nextRecordVersion(manager, input.pickupDispatchId);
        await this.outbox.enqueue(
            buildEnvelope({
                type: RETURN_PICKUP_STATUS_CHANGED_TOPIC,
                source: 'dispatch',
                occurredAt: input.changedAt,
                messageId: returnPickupMessageId(input.pickupDispatchId, input.status, recordVersion, input.changedAt),
                data: returnPickupStatusData({
                    rmaId: identity.rmaId,
                    pickupDispatchId: input.pickupDispatchId,
                    recordVersion,
                    status: input.status,
                    changedAt: input.changedAt,
                    reasonCode: input.reasonCode,
                    complaint: identity.complaint,
                }),
            }),
            { manager },
        );
        return recordVersion;
    }

    /** Queues `exception_reported` (same sequence as `status_changed`); answers the `recordVersion`, or `null` without an RMA. */
    async publishException(manager: EntityManager, input: PublishReturnPickupExceptionInput): Promise<number | null> {
        const identity = await this.identityOf(manager, input.pickupDispatchId);
        if (!identity) return null;
        const recordVersion = await this.nextRecordVersion(manager, input.pickupDispatchId);
        await this.outbox.enqueue(
            buildEnvelope({
                type: RETURN_PICKUP_EXCEPTION_REPORTED_TOPIC,
                source: 'dispatch',
                occurredAt: input.reportedAt,
                messageId: returnPickupMessageId(input.pickupDispatchId, 'exception', recordVersion, input.reportedAt),
                data: returnPickupExceptionData({
                    rmaId: identity.rmaId,
                    pickupDispatchId: input.pickupDispatchId,
                    recordVersion,
                    incidentId: input.incidentId,
                    reasonCode: input.reasonCode,
                    items: input.items,
                    evidenceRefs: input.evidenceRefs,
                    nextStep: input.nextStep,
                    reportedAt: input.reportedAt,
                    complaint: identity.complaint,
                }),
            }),
            { manager },
        );
        return recordVersion;
    }

    /**
     * Queues `cancel_requested`. The `cancellationRequestId` is the `messageId` of the message itself (contract), generated here and
     * answered so the caller stores it on the case. The version is always 1: a case has one cancellation request (the caller refuses
     * a second one while it is pending), and the version belongs to the RMA, not to the pickup.
     */
    async publishCancelRequested(manager: EntityManager, input: PublishCancelRequestedInput): Promise<{ cancellationRequestId: string; recordVersion: number }> {
        const cancellationRequestId = generateMessageId();
        const recordVersion = 1;
        const { rmaId, ...complaint } = input.complaint;
        await this.outbox.enqueue(
            buildEnvelope({
                type: RETURN_AUTHORIZATION_CANCEL_REQUESTED_TOPIC,
                source: 'dispatch',
                occurredAt: input.requestedAt,
                messageId: cancellationRequestId,
                data: cancelRequestedData({
                    cancellationRequestId,
                    rmaId,
                    pickupDispatchId: input.pickupDispatchId,
                    recordVersion,
                    reasonCode: input.reasonCode,
                    requestedAt: input.requestedAt,
                    complaint,
                }),
            }),
            { manager },
        );
        return { cancellationRequestId, recordVersion };
    }

    /** The RMA of the pickup and, when it came from a complaint, the four fields that tie the message to the same complaint. */
    private async identityOf(manager: EntityManager, pickupDispatchId: number): Promise<ReturnPickupIdentity | null> {
        const [row]: IdentityRow[] = await manager.query(
            `SELECT d.source_order_ref AS rma_id, c.delivery_complaint_case_id AS complaint_id, c.crm_case_id,
                    c.dispatch_id AS claimed_dispatch_id, c.authorization_request_id
               FROM dispatches d
               JOIN dispatch_types t ON t.dispatch_type_id = d.dispatch_type_id
               LEFT JOIN delivery_complaint_cases c ON c.rma_id = d.source_order_ref
              WHERE d.dispatch_id = $1 AND t.name = $2`,
            [pickupDispatchId, RETURN_PICKUP_TYPE],
        );
        if (!row || row.rma_id.startsWith(MANUAL_REF_PREFIX)) return null;
        if (row.complaint_id === null || row.crm_case_id === null || row.claimed_dispatch_id === null || row.authorization_request_id === null) {
            return { rmaId: row.rma_id };
        }
        return {
            rmaId: row.rma_id,
            complaint: {
                authorizationRequestId: row.authorization_request_id,
                complaintId: row.complaint_id,
                crmCaseId: row.crm_case_id,
                dispatchId: row.claimed_dispatch_id,
            },
        };
    }

    private async nextRecordVersion(manager: EntityManager, pickupDispatchId: number): Promise<number> {
        // An UPDATE ... RETURNING comes back as [rows, affectedCount] with the postgres driver.
        const [rows]: [{ return_pickup_record_version: number }[], number] = await manager.query(
            `UPDATE dispatches
                SET return_pickup_record_version = return_pickup_record_version + 1
              WHERE dispatch_id = $1
          RETURNING return_pickup_record_version`,
            [pickupDispatchId],
        );
        return rows[0].return_pickup_record_version;
    }
}
