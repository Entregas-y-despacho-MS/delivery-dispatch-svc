import { buildEnvelope, type MessageEnvelope } from '../../../../plugins/messaging/envelope/message-envelope.js';

/**
 * `dispatch.delivery_complaint.updated` — Dispatch tells the (simulated) CRM the current operational state of a complaint
 * (contracts/messages/schemas/dispatch.delivery_complaint.updated.schema.json). It is queued in the outbox in the same
 * transaction as the change it reports; each message carries the state in force, not a difference.
 */
export const COMPLAINT_UPDATED_TOPIC = 'dispatch.delivery_complaint.updated';
export const COMPLAINT_UPDATED_SCHEMA_VERSION = 1;

/**
 * Public states of the contract. The internal ones of the investigation (`received`, `assigned`) are never published.
 * `under_investigation` .. `authorization_pending` come from ES-45; the rest are reported by the return flow (HU 16).
 */
export type ComplaintPublicStatus =
    | 'under_investigation'
    | 'no_return_required'
    | 'not_confirmed'
    | 'authorization_pending'
    | 'authorization_approved'
    | 'authorization_rejected'
    | 'pickup_planned'
    | 'picked_up'
    | 'pickup_failed'
    | 'pickup_cancelled'
    | 'receipt_complete'
    | 'receipt_with_differences'
    | 'receipt_rejected';

/** What identifies the complaint in the message. `caseVersion` is the version of the CRM case Dispatch has applied. */
export interface ComplaintUpdateCase {
    complaintId: number;
    crmCaseId: string;
    caseVersion: number;
    dispatchId: number;
}

/**
 * Optional references. The schema decides which status admits which one (for example `receiptId` only in the receipt
 * states, `reasonCode` only in three of them), and the outbox refuses a message that breaks it.
 */
export interface ComplaintUpdateExtras {
    reasonCode?: string;
    rmaId?: string;
    pickupDispatchId?: number;
    receiptId?: string;
}

/** Builds the envelope; an extra that is not given is left out of `data` (the schema forbids `null`). */
export function buildComplaintUpdateEnvelope(
    complaint: ComplaintUpdateCase,
    status: ComplaintPublicStatus,
    recordVersion: number,
    changedAt: Date,
    extras: ComplaintUpdateExtras = {},
): MessageEnvelope {
    const references = Object.fromEntries(Object.entries(extras).filter(([, value]) => value !== undefined));
    return buildEnvelope({
        type: COMPLAINT_UPDATED_TOPIC,
        source: 'dispatch',
        schemaVersion: COMPLAINT_UPDATED_SCHEMA_VERSION,
        data: {
            crmCaseId: complaint.crmCaseId,
            complaintId: complaint.complaintId,
            dispatchId: complaint.dispatchId,
            caseVersion: complaint.caseVersion,
            recordVersion,
            status,
            changedAt: changedAt.toISOString(),
            ...references,
        },
    });
}
