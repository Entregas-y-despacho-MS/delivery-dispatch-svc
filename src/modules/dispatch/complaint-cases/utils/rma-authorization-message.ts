/**
 * `dispatch.rma.authorization_requested` — Dispatch asks Inventory to authorize a return after a `request_RMA`
 * verdict (contracts/messages/schemas/dispatch.rma.authorization_requested.schema.json). It is only queued in the
 * outbox, in the same transaction as the verdict.
 */
export const RMA_AUTHORIZATION_REQUESTED_TOPIC = 'dispatch.rma.authorization_requested';

/** Version 2 (ST-308.2) carries `complaintId` and `evidenceRefs`; version 1 only remains for messages already queued. */
export const RMA_AUTHORIZATION_SCHEMA_VERSION = 2;

/**
 * Evidence of the delivered dispatch that may be referenced. An OTP is a code, not evidence a person can look at, and the
 * receiver's name and document never leave in the message: only the opaque id of each record does.
 */
export const RMA_EVIDENCE_TYPES: readonly string[] = ['photo', 'signature'];

/** The contract caps `evidenceRefs` at 20; the oldest records are the ones referenced. */
export const RMA_MAX_EVIDENCE_REFS = 20;
