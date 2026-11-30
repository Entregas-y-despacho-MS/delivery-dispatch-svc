import { isDeepStrictEqual } from 'node:util';
import type { MessageValidator } from '../../src/plugins/messaging/envelope/message-validator.js';

/**
 * The Inventory side of a return that was born from a complaint: what it receives from Despachos and what it holds. As the
 * contract asks of any consumer (contracts/messages/README.md), every message is checked against its schema, a `messageId`
 * already seen is ignored, and `recordVersion` orders each sequence on its own: `status_changed` and `exception_reported`
 * share the one of the pickup, so a late message never replaces a newer state.
 *
 * It is deliberately strict with the producer: two contents under one `messageId`, two messages under one version of a
 * pickup, or a message whose references do not match the authorization request it belongs to, are kept as violations.
 *
 * It decides like Inventory too, but only keeps note of it (`decide`): the messages it answers with are built by the suite
 * with the references this simulator received, and published to the broker of each suite.
 */
export const AUTHORIZATION_REQUESTED = 'dispatch.rma.authorization_requested';
export const PICKUP_STATUS_CHANGED = 'dispatch.return_pickup.status_changed';
export const PICKUP_EXCEPTION_REPORTED = 'dispatch.return_pickup.exception_reported';
export const CANCEL_REQUESTED = 'dispatch.return_authorization.cancel_requested';
/** Only for a receipt with differences: the pickup ends in `incident` and Despachos reports it with the generic message. */
export const TRANSFER_STATUS_CHANGED = 'dispatch.transfer.status_changed';

/**
 * Starting a route sends this one for every stop, return pickups included (with the RMA as `salesOrderId`). It does not
 * change anything of the return: it is only received.
 */
export const SHIPMENT_DEPARTED = 'dispatch.shipment.departed';

export const INVENTORY_SUBSCRIPTIONS = [
    AUTHORIZATION_REQUESTED, PICKUP_STATUS_CHANGED, PICKUP_EXCEPTION_REPORTED, CANCEL_REQUESTED, TRANSFER_STATUS_CHANGED, SHIPMENT_DEPARTED,
];

export type InventoryOutcome = 'applied' | 'duplicate' | 'stale' | 'invalid';

export interface DispatchMessage {
    messageId: string;
    type: string;
    schemaVersion: number;
    source: string;
    occurredAt: string;
    data: Record<string, unknown>;
}

export type InventoryDecision =
    | { kind: 'approved'; rmaId: string; recordVersion: number }
    | { kind: 'rejected'; authorizationRequestId: string; reasonCode: string }
    | { kind: 'cancelled'; rmaId: string; recordVersion: number; reasonCode: string }
    | { kind: 'receipt'; rmaId: string; receiptId: string; result: string };

export interface InventoryReturnState {
    authorization: 'pending' | 'approved' | 'rejected' | 'cancelled';
    rmaId: string | null;
    /** Version of the RMA Inventory has in force (the last one it sent). */
    rmaVersion: number;
    /** What Despachos reported about the pickup, in the order of its own sequence: `version:status`. */
    pickup: string[];
    /** The state in force: the highest version applied, whatever the arrival order. */
    pickupStatus: string | null;
    cancellationRequested: boolean;
    receipt: string | null;
}

interface Authorization {
    request: DispatchMessage;
    decision: 'pending' | 'approved' | 'rejected' | 'cancelled';
    rmaId: string | null;
    rmaVersion: number;
    receipt: string | null;
}

const REFERENCES = ['authorizationRequestId', 'complaintId', 'crmCaseId', 'dispatchId'] as const;

export class InventoryReturnsSimulator {
    private readonly messages = new Map<string, DispatchMessage>();
    private readonly authorizations = new Map<string, Authorization>();
    /** Pickup messages by RMA and `recordVersion`. */
    private readonly pickups = new Map<string, Map<number, DispatchMessage>>();
    private readonly highest = new Map<string, number>();
    private readonly cancelRequests = new Map<string, DispatchMessage>();
    readonly arrivals: { messageId: string; topic: string; outcome: InventoryOutcome }[] = [];
    readonly violations: string[] = [];

    constructor(private readonly contracts: MessageValidator) {}

    /** Receives the body exactly as a broker hands it over. */
    receive(topic: string, raw: string): InventoryOutcome {
        let message: DispatchMessage;
        try {
            message = JSON.parse(raw) as DispatchMessage;
        } catch {
            this.violations.push(`A message of ${topic} that is not JSON arrived.`);
            return 'invalid';
        }
        const result = this.contracts.validate(topic, message);
        if (!result.valid) {
            this.violations.push(`Message ${message.messageId} of ${topic} breaks the contract: ${JSON.stringify(result.errors)}`);
            return this.note(message, topic, 'invalid');
        }
        const seen = this.messages.get(message.messageId);
        if (seen) {
            if (!isDeepStrictEqual(seen, message)) this.violations.push(`messageId ${message.messageId} arrived with two different contents.`);
            return this.note(message, topic, 'duplicate');
        }
        this.messages.set(message.messageId, message);

        if (topic === AUTHORIZATION_REQUESTED) return this.note(message, topic, this.openAuthorization(message));
        // The generic messages only identify the traslado by its order reference, which for a return is the RMA.
        if (topic === TRANSFER_STATUS_CHANGED || topic === SHIPMENT_DEPARTED) return this.note(message, topic, 'applied');

        const rmaId = message.data.rmaId as string;
        this.checkReferences(message, rmaId);
        if (topic === CANCEL_REQUESTED) {
            if (this.cancelRequests.has(rmaId)) this.violations.push(`RMA ${rmaId} has two different cancellation requests.`);
            if (message.data.cancellationRequestId !== message.messageId) this.violations.push(`cancellationRequestId of RMA ${rmaId} is not its messageId.`);
            this.cancelRequests.set(rmaId, message);
            return this.note(message, topic, 'applied');
        }

        const version = message.data.recordVersion as number;
        const ledger = this.pickups.get(rmaId) ?? new Map<number, DispatchMessage>();
        this.pickups.set(rmaId, ledger);
        if (ledger.has(version)) this.violations.push(`RMA ${rmaId} has two different pickup messages with recordVersion ${version}.`);
        else ledger.set(version, message);
        if (version <= (this.highest.get(rmaId) ?? 0)) return this.note(message, topic, 'stale');
        this.highest.set(rmaId, version);
        return this.note(message, topic, 'applied');
    }

    /** What Inventory decided and told Despachos. */
    decide(decision: InventoryDecision): void {
        if (decision.kind === 'rejected') {
            const found = this.authorizations.get(decision.authorizationRequestId);
            if (found) found.decision = 'rejected';
            return;
        }
        const found = this.byRma(decision.rmaId);
        if (!found) {
            this.violations.push(`Inventory decided about RMA ${decision.rmaId}, which it never assigned.`);
            return;
        }
        if (decision.kind === 'receipt') {
            found.receipt = `${decision.receiptId}:${decision.result}`;
            return;
        }
        found.decision = decision.kind;
        found.rmaVersion = Math.max(found.rmaVersion, decision.recordVersion);
    }

    /** Inventory gives the RMA its own id when it evaluates the request it received. */
    assignRma(authorizationRequestId: string, rmaId: string): void {
        const found = this.authorizations.get(authorizationRequestId);
        if (!found) throw new Error(`Inventory never received the authorization request ${authorizationRequestId}.`);
        found.rmaId = rmaId;
    }

    /** The request Inventory received for a complaint, or nothing if none arrived. */
    requestOf(complaintId: number): DispatchMessage | undefined {
        return [...this.authorizations.values()].find((entry) => entry.request.data.complaintId === complaintId)?.request;
    }

    cancelRequestOf(rmaId: string): DispatchMessage | undefined {
        return this.cancelRequests.get(rmaId);
    }

    /** Every message of the pickup, ordered by its sequence. */
    pickupMessages(rmaId: string): DispatchMessage[] {
        return [...(this.pickups.get(rmaId)?.values() ?? [])].sort((a, b) => (a.data.recordVersion as number) - (b.data.recordVersion as number));
    }

    /** `dispatch.transfer.status_changed` received about the RMA. */
    transfersOf(rmaId: string): DispatchMessage[] {
        return [...this.messages.values()].filter((message) => message.type === TRANSFER_STATUS_CHANGED && message.data.salesOrderId === rmaId);
    }

    allMessages(): DispatchMessage[] {
        return [...this.messages.values()];
    }

    stateOf(complaintId: number): InventoryReturnState | null {
        const found = [...this.authorizations.values()].find((entry) => entry.request.data.complaintId === complaintId);
        if (!found) return null;
        const messages = found.rmaId === null ? [] : this.pickupMessages(found.rmaId);
        const label = (message: DispatchMessage) => `${message.data.recordVersion}:${(message.data.status as string | undefined) ?? 'exception'}`;
        const inForce = messages.filter((message) => message.type === PICKUP_STATUS_CHANGED).at(-1);
        return {
            authorization: found.decision,
            rmaId: found.rmaId,
            rmaVersion: found.rmaVersion,
            pickup: messages.map(label),
            pickupStatus: (inForce?.data.status as string | undefined) ?? null,
            cancellationRequested: found.rmaId !== null && this.cancelRequests.has(found.rmaId),
            receipt: found.receipt,
        };
    }

    private openAuthorization(message: DispatchMessage): InventoryOutcome {
        const id = message.data.authorizationRequestId as string;
        if (this.authorizations.has(id)) {
            this.violations.push(`Authorization request ${id} arrived under two different messages.`);
            return 'stale';
        }
        this.authorizations.set(id, { request: message, decision: 'pending', rmaId: null, rmaVersion: 0, receipt: null });
        return 'applied';
    }

    /** A pickup message of a complaint carries the same four references as the request its RMA answers. */
    private checkReferences(message: DispatchMessage, rmaId: string): void {
        const found = this.byRma(rmaId);
        if (!found) {
            this.violations.push(`Message ${message.messageId} speaks about RMA ${rmaId}, which Inventory never assigned.`);
            return;
        }
        for (const name of REFERENCES) {
            if (message.data[name] !== found.request.data[name]) {
                this.violations.push(`Message ${message.messageId} of RMA ${rmaId}: ${name} does not match the authorization request.`);
            }
        }
    }

    private byRma(rmaId: string): Authorization | undefined {
        return [...this.authorizations.values()].find((entry) => entry.rmaId === rmaId);
    }

    private note(message: DispatchMessage, topic: string, outcome: InventoryOutcome): InventoryOutcome {
        this.arrivals.push({ messageId: message.messageId, topic, outcome });
        return outcome;
    }
}
