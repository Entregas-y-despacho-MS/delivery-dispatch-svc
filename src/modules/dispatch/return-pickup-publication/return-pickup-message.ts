import { createHash } from 'node:crypto';

/**
 * Messages Despachos sends to Inventory about a return pickup (ST-308.4, ES-308). The three contracts live in
 * `contracts/messages/schemas/`; the outbox validates every payload against them before it is stored.
 */
export const RETURN_PICKUP_STATUS_CHANGED_TOPIC = 'dispatch.return_pickup.status_changed';
export const RETURN_PICKUP_EXCEPTION_REPORTED_TOPIC = 'dispatch.return_pickup.exception_reported';
export const RETURN_AUTHORIZATION_CANCEL_REQUESTED_TOPIC = 'dispatch.return_authorization.cancel_requested';

/** Public states of `dispatch.return_pickup.status_changed`. `reasonCode` is mandatory in `pickup_failed` and `cancelled`. */
export type ReturnPickupStatus = 'planned' | 'picked_up' | 'pickup_failed' | 'arrived' | 'cancelled';

/** The four fields that identify the complaint travel together, or none: an RMA that did not start from a complaint has none. */
export interface ReturnPickupComplaintRefs {
    authorizationRequestId: string;
    complaintId: number;
    crmCaseId: string;
    /** The delivered dispatch the complaint is about (not the pickup). */
    dispatchId: number;
}

/** A package or product with a difference; exactly one of `packageId` / `itemCode`. */
export interface ReturnPickupExceptionItem {
    packageId?: string;
    itemCode?: string;
    expectedQuantity: number;
    observedQuantity: number;
}

export type ReturnPickupNextStep = 'await_new_instructions' | 'request_cancellation';

/**
 * Deterministic UUID v7 for the message of one `(pickup, kind, recordVersion)`: the same fact keeps the same id, so queuing it twice
 * is one message (the outbox ignores a repeated `messageId`). The time part is the instant of the fact.
 */
export function returnPickupMessageId(pickupDispatchId: number, kind: string, recordVersion: number, occurredAt: Date): string {
    const timestamp = Math.max(0, Math.trunc(occurredAt.getTime())).toString(16).slice(-12).padStart(12, '0');
    const entropy = createHash('sha256').update(`return-pickup:${pickupDispatchId}:${kind}:${recordVersion}`).digest('hex');
    const randA = ((Number.parseInt(entropy.slice(0, 3), 16) & 0x0fff) | 0x7000).toString(16);
    const randB = ((Number.parseInt(entropy.slice(3, 6), 16) & 0x3fff) | 0x8000).toString(16);
    return `${timestamp.slice(0, 8)}-${timestamp.slice(8)}-${randA}-${randB}-${entropy.slice(6, 18)}`;
}

/** Leaves out what is not given: the schemas forbid `null` and the complaint fields are all-or-nothing. */
function present(values: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));
}

export function returnPickupStatusData(input: {
    rmaId: string;
    pickupDispatchId: number;
    recordVersion: number;
    status: ReturnPickupStatus;
    changedAt: Date;
    reasonCode?: string;
    complaint?: ReturnPickupComplaintRefs;
}): Record<string, unknown> {
    return present({
        rmaId: input.rmaId,
        pickupDispatchId: input.pickupDispatchId,
        recordVersion: input.recordVersion,
        status: input.status,
        changedAt: input.changedAt.toISOString(),
        reasonCode: input.reasonCode,
        ...input.complaint,
    });
}

export function returnPickupExceptionData(input: {
    rmaId: string;
    pickupDispatchId: number;
    recordVersion: number;
    incidentId: string;
    reasonCode: string;
    items: ReturnPickupExceptionItem[];
    evidenceRefs?: string[];
    nextStep: ReturnPickupNextStep;
    reportedAt: Date;
    complaint?: ReturnPickupComplaintRefs;
}): Record<string, unknown> {
    return present({
        rmaId: input.rmaId,
        pickupDispatchId: input.pickupDispatchId,
        recordVersion: input.recordVersion,
        incidentId: input.incidentId,
        reasonCode: input.reasonCode,
        items: input.items.map((item) => present({ ...item })),
        evidenceRefs: input.evidenceRefs,
        nextStep: input.nextStep,
        reportedAt: input.reportedAt.toISOString(),
        ...input.complaint,
    });
}

export function cancelRequestedData(input: {
    cancellationRequestId: string;
    rmaId: string;
    pickupDispatchId?: number;
    recordVersion: number;
    reasonCode: string;
    requestedAt: Date;
    complaint: ReturnPickupComplaintRefs;
}): Record<string, unknown> {
    return present({
        cancellationRequestId: input.cancellationRequestId,
        rmaId: input.rmaId,
        pickupDispatchId: input.pickupDispatchId,
        recordVersion: input.recordVersion,
        reasonCode: input.reasonCode,
        requestedAt: input.requestedAt.toISOString(),
        ...input.complaint,
    });
}
