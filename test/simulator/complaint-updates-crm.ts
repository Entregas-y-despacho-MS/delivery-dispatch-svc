import { isDeepStrictEqual } from 'node:util';
import type { MessageValidator } from '../../src/plugins/messaging/envelope/message-validator.js';

/**
 * The CRM side of `dispatch.delivery_complaint.updated`, as the contract asks the consumer to behave
 * (contracts/messages/README.md, «Orden e idempotencia»): every message is checked against its schema, a `messageId`
 * already seen is ignored, and an update whose `recordVersion` is not newer than the applied one never replaces the state
 * of the case. `caseVersion` correlates and never orders.
 *
 * It is deliberately strict with the producer: dropping a duplicate or a late message is normal, but two different
 * contents under one `messageId`, or two different messages under one `recordVersion` of a case, would make the order
 * ambiguous, so they are kept as violations instead of being swallowed.
 */
export const COMPLAINT_UPDATED = 'dispatch.delivery_complaint.updated';

export type CrmOutcome = 'applied' | 'duplicate' | 'stale' | 'invalid';

export type ComplaintUpdateData = Record<string, unknown> & {
    crmCaseId: string;
    complaintId: number;
    dispatchId: number;
    caseVersion: number;
    recordVersion: number;
    status: string;
    changedAt: string;
};

export interface ComplaintUpdateMessage {
    messageId: string;
    type: string;
    schemaVersion: number;
    source: string;
    occurredAt: string;
    data: ComplaintUpdateData;
}

interface CaseLedger {
    /** Every distinct update received, by `recordVersion`. */
    byVersion: Map<number, ComplaintUpdateMessage>;
    current: ComplaintUpdateMessage | undefined;
    /** The successive states the case of CRM went through, in the order they were applied. */
    applied: ComplaintUpdateData[];
    arrivals: { recordVersion: number; outcome: CrmOutcome }[];
}

export class CrmComplaintConsumer {
    private readonly cases = new Map<string, CaseLedger>();
    private readonly messages = new Map<string, ComplaintUpdateMessage>();
    readonly violations: string[] = [];

    constructor(private readonly contracts: MessageValidator) {}

    /** Receives the body exactly as a broker hands it over. */
    receive(raw: string): CrmOutcome {
        let message: ComplaintUpdateMessage;
        try {
            message = JSON.parse(raw) as ComplaintUpdateMessage;
        } catch {
            this.violations.push('A message that is not JSON arrived.');
            return 'invalid';
        }
        const result = this.contracts.validate(COMPLAINT_UPDATED, message);
        if (!result.valid) {
            this.violations.push(`Message ${message.messageId} breaks the contract: ${JSON.stringify(result.errors)}`);
            return 'invalid';
        }

        const ledger = this.ledgerOf(message.data.crmCaseId);
        const { recordVersion } = message.data;
        const seen = this.messages.get(message.messageId);
        if (seen) {
            if (!isDeepStrictEqual(seen, message)) this.violations.push(`messageId ${message.messageId} arrived with two different contents.`);
            return this.note(ledger, recordVersion, 'duplicate');
        }
        this.messages.set(message.messageId, message);

        if (ledger.byVersion.has(recordVersion)) {
            this.violations.push(`Case ${message.data.crmCaseId} has two different messages with recordVersion ${recordVersion}.`);
        } else {
            ledger.byVersion.set(recordVersion, message);
        }
        if (ledger.current && recordVersion <= ledger.current.data.recordVersion) return this.note(ledger, recordVersion, 'stale');

        ledger.current = message;
        ledger.applied.push(message.data);
        return this.note(ledger, recordVersion, 'applied');
    }

    /** The history CRM can rebuild: every distinct update, ordered by `recordVersion`, whatever the arrival order was. */
    timeline(crmCaseId: string): ComplaintUpdateData[] {
        return this.messagesOf(crmCaseId).map((message) => message.data);
    }

    messagesOf(crmCaseId: string): ComplaintUpdateMessage[] {
        return [...this.ledgerOf(crmCaseId).byVersion.values()].sort((a, b) => a.data.recordVersion - b.data.recordVersion);
    }

    allMessages(): ComplaintUpdateMessage[] {
        return [...this.messages.values()];
    }

    current(crmCaseId: string): ComplaintUpdateData | undefined {
        return this.ledgerOf(crmCaseId).current?.data;
    }

    appliedHistory(crmCaseId: string): ComplaintUpdateData[] {
        return [...this.ledgerOf(crmCaseId).applied];
    }

    arrivals(crmCaseId: string): { recordVersion: number; outcome: CrmOutcome }[] {
        return [...this.ledgerOf(crmCaseId).arrivals];
    }

    private note(ledger: CaseLedger, recordVersion: number, outcome: CrmOutcome): CrmOutcome {
        ledger.arrivals.push({ recordVersion, outcome });
        return outcome;
    }

    private ledgerOf(crmCaseId: string): CaseLedger {
        let ledger = this.cases.get(crmCaseId);
        if (!ledger) {
            ledger = { byVersion: new Map(), current: undefined, applied: [], arrivals: [] };
            this.cases.set(crmCaseId, ledger);
        }
        return ledger;
    }
}
