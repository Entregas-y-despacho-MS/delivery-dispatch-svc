import { Injectable } from '@nestjs/common';
import { RejectedMessageException } from '../../../../plugins/messaging/exceptions/rejected-message.exception.js';
import type { TransactionOptions } from '../../../../plugins/messaging/inbound-message-transaction.port.js';
import { ComplaintUpdateOutboxService } from '../../../dispatch/complaint-cases/services/complaint-update-outbox.service.js';
import type { RmaPickupRequestedData } from '../domain/rma-pickup-message.types.js';

/** Outcome Inventory reported for an authorization request, as stored in `delivery_complaint_cases.authorization_status`. */
export type RmaAuthorizationStatus = 'approved' | 'rejected' | 'cancelled';

/** The complaint case an authorization request belongs to, read with its row locked (`FOR UPDATE`). */
export interface AuthorizationCase {
    complaintId: number;
    crmCaseId: string;
    caseVersion: number;
    dispatchId: number;
    authorizationRequestId: string;
    rmaId: string | null;
    authorizationStatus: RmaAuthorizationStatus | null;
    authorizationRecordVersion: number | null;
}

interface AuthorizationCaseRow {
    delivery_complaint_case_id: number;
    crm_case_id: string;
    case_version: number;
    dispatch_id: number;
    authorization_request_id: string;
    rma_id: string | null;
    authorization_status: RmaAuthorizationStatus | null;
    authorization_record_version: number | null;
}

const CASE_COLUMNS = `delivery_complaint_case_id, crm_case_id, case_version, dispatch_id, authorization_request_id,
    rma_id, authorization_status, authorization_record_version`;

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

    private async pickupExists(rmaId: string, options: TransactionOptions): Promise<boolean> {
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
        authorizationRecordVersion: row.authorization_record_version,
    };
}

function reject(code: RejectedMessageException['reasonCode'], path: string, keyword: string, message: string): RejectedMessageException {
    return new RejectedMessageException([{ path, keyword, message }], code);
}
