import { Injectable } from '@nestjs/common';
import { RejectedMessageException } from '../../../../plugins/messaging/exceptions/rejected-message.exception.js';
import type { TransactionOptions } from '../../../../plugins/messaging/inbound-message-transaction.port.js';
import { ComplaintUpdateOutboxService } from '../../../dispatch/complaint-cases/services/complaint-update-outbox.service.js';
import type { RmaPickupCancelledData, RmaPickupRequestedData } from '../domain/rma-pickup-message.types.js';

/** Outcome Inventory reported for an authorization request, as stored in `delivery_complaint_cases.authorization_status`. */
export type RmaAuthorizationStatus = 'approved' | 'cancel_pending' | 'rejected' | 'cancelled';

/** The complaint case an authorization request belongs to, read with its row locked (`FOR UPDATE`). */
export interface AuthorizationCase {
    complaintId: number;
    crmCaseId: string;
    caseVersion: number;
    dispatchId: number;
    authorizationRequestId: string;
    rmaId: string | null;
    authorizationStatus: RmaAuthorizationStatus | null;
    authorizationReasonCode: string | null;
    authorizationRecordVersion: number | null;
    /** The cancellation Despachos asked Inventory for (ST-308.4); `null` when none was asked. */
    cancellationRequestId: string | null;
}

/** `inventory.return.authorization_rejected` — data (contracts/messages/schemas/inventory.return.authorization_rejected.schema.json). */
export interface RmaAuthorizationRejectedData {
    authorizationRequestId: string;
    decision: 'rejected';
    decidedAt: string;
    reasonCode: string;
    recordVersion: number;
}

interface AuthorizationCaseRow {
    delivery_complaint_case_id: number;
    crm_case_id: string;
    case_version: number;
    dispatch_id: number;
    authorization_request_id: string;
    rma_id: string | null;
    authorization_status: RmaAuthorizationStatus | null;
    authorization_reason_code: string | null;
    authorization_record_version: number | null;
    cancellation_request_id: string | null;
}

const CASE_COLUMNS = `delivery_complaint_case_id, crm_case_id, case_version, dispatch_id, authorization_request_id,
    rma_id, authorization_status, authorization_reason_code, authorization_record_version, cancellation_request_id`;

/**
 * ST-308.3 (ES-308) — correlates Inventory's decisions on an RMA with the complaint case that asked for it, and records the
 * outcome on the case. Inventory is the only one that approves, rejects or cancels; Dispatch only registers the decision.
 * Everything runs in the inbound transaction the caller opens, so a rejected message leaves nothing behind.
 *
 * Every lookup that precedes a write takes the case row (`FOR UPDATE`): that serializes an approval and a rejection of the
 * same request, and it is what `ComplaintUpdateOutboxService.record` requires before raising the case's counter.
 */
@Injectable()
export class RmaAuthorizationService {
    constructor(private readonly updates: ComplaintUpdateOutboxService) {}

    /**
     * Correlation of `inventory.return.requested`.
     * - Version 2 names the authorization request: it must exist, must not be rejected, and the case and the RMA must not
     *   belong to anything else. Returns the locked case.
     * - Version 1 has no correlation and only serves RMA flows that did not start from a complaint: an RMA already linked to
     *   a case must come in version 2. Returns `null`; a v1 message is never associated to a complaint by guessing.
     * Throws `RejectedMessageException` before writing anything.
     */
    async correlateApproval(
        schemaVersion: number,
        data: RmaPickupRequestedData,
        options: TransactionOptions,
    ): Promise<AuthorizationCase | null> {
        if (schemaVersion < 2 || data.authorizationRequestId === undefined) {
            if (await this.findByRmaId(data.rmaId, options)) {
                throw reject('correlated_rma_requires_v2', '/data/authorizationRequestId', 'required', 'This RMA belongs to a complaint: send it in schema version 2 with authorizationRequestId.');
            }
            return null;
        }

        const found = await this.lockByAuthorizationRequestId(data.authorizationRequestId, options);
        if (!found) {
            throw reject('unknown_authorization', '/data/authorizationRequestId', 'unknownAuthorization', `Unknown authorization request ${data.authorizationRequestId}.`);
        }
        if (found.authorizationStatus === 'rejected') {
            throw reject('authorization_already_rejected', '/data/authorizationRequestId', 'alreadyRejected', 'Inventory already rejected this authorization request.');
        }
        if (found.rmaId !== null && found.rmaId !== data.rmaId) {
            throw reject('ambiguous_correlation', '/data/rmaId', 'ambiguousCorrelation', 'The authorization request is already linked to another RMA.');
        }
        if (found.rmaId === null) {
            // First message of this RMA for the case: the RMA must be free (no other case, no pickup that came without one).
            const other = await this.findByRmaId(data.rmaId, options);
            if (other || (await this.pickupExists(data.rmaId, options))) {
                throw reject('ambiguous_correlation', '/data/rmaId', 'ambiguousCorrelation', 'The RMA is already linked to another case or pickup.');
            }
        }
        return found;
    }

    /**
     * Records the approval on the case and tells CRM, in the same transaction. Only the first approval changes the case:
     * a later version of the same RMA updates the pickup but is not a new state of the complaint, and a cancelled case
     * is not reopened.
     */
    async recordApproval(
        complaint: AuthorizationCase,
        data: RmaPickupRequestedData,
        pickupDispatchId: number,
        options: TransactionOptions,
    ): Promise<void> {
        if (complaint.authorizationStatus !== null) return;
        const manager = this.manager(options);
        await manager.query(
            `UPDATE delivery_complaint_cases
                SET rma_id = $2, authorization_status = 'approved', authorization_decided_at = $3,
                    authorization_reason_code = NULL, authorization_record_version = NULL
              WHERE delivery_complaint_case_id = $1`,
            [complaint.complaintId, data.rmaId, data.approvedAt],
        );
        await this.updates.record(
            manager,
            { complaintId: complaint.complaintId, crmCaseId: complaint.crmCaseId, caseVersion: complaint.caseVersion, dispatchId: complaint.dispatchId },
            'authorization_approved',
            new Date(data.approvedAt),
            { rmaId: data.rmaId, pickupDispatchId },
        );
    }

    /**
     * Registers Inventory's rejection of an authorization request. It never creates a pickup and never touches one.
     * - Unknown request → rejected (`unknown_authorization`); already approved or cancelled (it has an RMA) → rejected
     *   (`authorization_already_approved`): Inventory's two decisions cannot contradict each other.
     * - The sequence is per request (`authorization_record_version`): a version that is not newer than the stored one is
     *   `ignored`, so a repeated or stale rejection changes nothing.
     * - The first rejection stores the outcome and tells CRM; a newer one only refreshes the stored data, and tells CRM again
     *   only if the reason changed (the update carries the state in force).
     */
    async recordRejection(data: RmaAuthorizationRejectedData, options: TransactionOptions): Promise<'recorded' | 'updated' | 'ignored'> {
        const complaint = await this.lockByAuthorizationRequestId(data.authorizationRequestId, options);
        if (!complaint) {
            throw reject('unknown_authorization', '/data/authorizationRequestId', 'unknownAuthorization', `Unknown authorization request ${data.authorizationRequestId}.`);
        }
        // `cancel_pending` is an approved RMA whose cancellation was asked for: it has an RMA, so it cannot be rejected either (the
        // `CHECK` of the case would refuse the write and the message would be redelivered to the dead-letter for no reason).
        if (complaint.authorizationStatus === 'approved' || complaint.authorizationStatus === 'cancel_pending' || complaint.authorizationStatus === 'cancelled') {
            throw reject('authorization_already_approved', '/data/authorizationRequestId', 'alreadyApproved', 'Inventory already approved this authorization request.');
        }
        const alreadyRejected = complaint.authorizationStatus === 'rejected';
        if (alreadyRejected && data.recordVersion <= (complaint.authorizationRecordVersion ?? 0)) return 'ignored';

        const manager = this.manager(options);
        await manager.query(
            `UPDATE delivery_complaint_cases
                SET authorization_status = 'rejected', authorization_reason_code = $2, authorization_decided_at = $3,
                    authorization_record_version = $4
              WHERE delivery_complaint_case_id = $1`,
            [complaint.complaintId, data.reasonCode, data.decidedAt, data.recordVersion],
        );
        if (alreadyRejected && complaint.authorizationReasonCode === data.reasonCode) return 'updated';
        await this.updates.record(
            manager,
            { complaintId: complaint.complaintId, crmCaseId: complaint.crmCaseId, caseVersion: complaint.caseVersion, dispatchId: complaint.dispatchId },
            'authorization_rejected',
            new Date(data.decidedAt),
            { reasonCode: data.reasonCode },
        );
        return alreadyRejected ? 'updated' : 'recorded';
    }

    /**
     * Correlation of `inventory.return.cancelled`: the case of the RMA, locked, or `null` for an RMA that did not come from a
     * complaint (Inventory can cancel one on its own). When the message names an `authorizationRequestId` it must be the
     * case's: an id Dispatch does not know is `unknown_authorization`, one that belongs to another case or RMA is
     * `ambiguous_correlation`. Throws `RejectedMessageException` before writing anything.
     */
    async correlateCancellation(data: RmaPickupCancelledData, options: TransactionOptions): Promise<AuthorizationCase | null> {
        const linked = await this.lockByRmaId(data.rmaId, options);
        // The confirmation of a cancellation Despachos asked for answers that request: it must be the case's one.
        if (data.cancellationRequestId !== undefined && linked?.cancellationRequestId !== data.cancellationRequestId) {
            throw reject('ambiguous_correlation', '/data/cancellationRequestId', 'ambiguousCorrelation', 'The cancellation request does not belong to this RMA.');
        }
        if (data.authorizationRequestId === undefined || linked?.authorizationRequestId === data.authorizationRequestId) return linked;

        const named = await this.lockByAuthorizationRequestId(data.authorizationRequestId, options);
        if (!named) {
            throw reject('unknown_authorization', '/data/authorizationRequestId', 'unknownAuthorization', `Unknown authorization request ${data.authorizationRequestId}.`);
        }
        // The cancellation got ahead of its approval: the request is still unanswered and nothing else holds the RMA.
        if (!linked && named.rmaId === null && named.authorizationStatus === null && !(await this.pickupExists(data.rmaId, options))) return named;
        throw reject('ambiguous_correlation', '/data/authorizationRequestId', 'ambiguousCorrelation', 'The authorization request does not belong to this RMA.');
    }

    /**
     * Records a cancellation that arrived before the approval of its RMA: the case ends `cancelled`, linked to the RMA, and CRM is
     * told, in the same transaction. There is no pickup, so the update carries no `pickupDispatchId`. The approval that arrives
     * later creates no pickup.
     */
    async recordEarlyCancellation(complaint: AuthorizationCase, data: RmaPickupCancelledData, options: TransactionOptions): Promise<void> {
        const manager = this.manager(options);
        await manager.query(
            `UPDATE delivery_complaint_cases
                SET rma_id = $2, authorization_status = 'cancelled', authorization_reason_code = $3, authorization_decided_at = $4,
                    authorization_record_version = NULL
              WHERE delivery_complaint_case_id = $1`,
            [complaint.complaintId, data.rmaId, data.reasonCode, data.cancelledAt],
        );
        await this.updates.record(
            manager,
            { complaintId: complaint.complaintId, crmCaseId: complaint.crmCaseId, caseVersion: complaint.caseVersion, dispatchId: complaint.dispatchId },
            'pickup_cancelled',
            new Date(data.cancelledAt),
            { rmaId: data.rmaId, reasonCode: data.reasonCode },
        );
    }

    /**
     * Records on the case that its approved RMA was cancelled, and tells CRM, in the same transaction. Only an approved case
     * changes (a repeated cancellation, or a case already cancelled, does nothing). Inventory is the one that cancels the RMA, so it
     * is recorded whatever the stop is doing: cancelled now, cancelled earlier by the coordinator, or on the street and left to the
     * coordinator (alerted). CRM hears `pickup_cancelled`, the closest state of its contract to «the return will not happen».
     */
    async recordCancellation(complaint: AuthorizationCase, data: RmaPickupCancelledData, pickupDispatchId: number, options: TransactionOptions): Promise<void> {
        // `cancel_pending` (Despachos asked for it) and `approved` (Inventory cancels on its own) both end here; the request, if any, stays.
        if (complaint.authorizationStatus !== 'approved' && complaint.authorizationStatus !== 'cancel_pending') return;
        const manager = this.manager(options);
        await manager.query(
            `UPDATE delivery_complaint_cases
                SET authorization_status = 'cancelled', authorization_reason_code = $2, authorization_decided_at = $3,
                    authorization_record_version = NULL
              WHERE delivery_complaint_case_id = $1`,
            [complaint.complaintId, data.reasonCode, data.cancelledAt],
        );
        await this.updates.record(
            manager,
            { complaintId: complaint.complaintId, crmCaseId: complaint.crmCaseId, caseVersion: complaint.caseVersion, dispatchId: complaint.dispatchId },
            'pickup_cancelled',
            new Date(data.cancelledAt),
            { rmaId: data.rmaId, pickupDispatchId, reasonCode: data.reasonCode },
        );
    }

    private async lockByRmaId(rmaId: string, options: TransactionOptions): Promise<AuthorizationCase | null> {
        const [row] = (await this.manager(options).query(
            `SELECT ${CASE_COLUMNS} FROM delivery_complaint_cases WHERE rma_id = $1 FOR UPDATE`,
            [rmaId],
        )) as AuthorizationCaseRow[];
        return row ? toCase(row) : null;
    }

    async lockByAuthorizationRequestId(authorizationRequestId: string, options: TransactionOptions): Promise<AuthorizationCase | null> {
        const [row] = (await this.manager(options).query(
            `SELECT ${CASE_COLUMNS} FROM delivery_complaint_cases WHERE authorization_request_id = $1 FOR UPDATE`,
            [authorizationRequestId],
        )) as AuthorizationCaseRow[];
        return row ? toCase(row) : null;
    }

    async findByRmaId(rmaId: string, options: TransactionOptions): Promise<AuthorizationCase | null> {
        const [row] = (await this.manager(options).query(
            `SELECT ${CASE_COLUMNS} FROM delivery_complaint_cases WHERE rma_id = $1`,
            [rmaId],
        )) as AuthorizationCaseRow[];
        return row ? toCase(row) : null;
    }

    async pickupExists(rmaId: string, options: TransactionOptions): Promise<boolean> {
        const rows = (await this.manager(options).query(
            `SELECT 1 FROM dispatches d
               JOIN dispatch_types t ON t.dispatch_type_id = d.dispatch_type_id
              WHERE t.name = 'warehouse_return_pickup' AND d.source_order_ref = $1 LIMIT 1`,
            [rmaId],
        )) as unknown[];
        return rows.length > 0;
    }

    private manager(options: TransactionOptions) {
        if (!options.manager) throw new Error('RMA authorization handling requires the inbound transaction manager.');
        return options.manager;
    }
}

function toCase(row: AuthorizationCaseRow): AuthorizationCase {
    return {
        complaintId: row.delivery_complaint_case_id,
        crmCaseId: row.crm_case_id,
        caseVersion: row.case_version,
        dispatchId: row.dispatch_id,
        authorizationRequestId: row.authorization_request_id,
        rmaId: row.rma_id,
        authorizationStatus: row.authorization_status,
        authorizationReasonCode: row.authorization_reason_code,
        authorizationRecordVersion: row.authorization_record_version,
        cancellationRequestId: row.cancellation_request_id,
    };
}

function reject(code: RejectedMessageException['reasonCode'], path: string, keyword: string, message: string): RejectedMessageException {
    return new RejectedMessageException([{ path, keyword, message }], code);
}
