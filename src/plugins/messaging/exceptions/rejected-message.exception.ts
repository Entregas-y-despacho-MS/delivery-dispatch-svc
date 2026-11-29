import type { MessageValidationError } from '../envelope/message-validator.js';
import type { InboundRejectionReasonCode } from '../inbound-message-rejection.port.js';

/** A handler throws this for a business-invalid message that must go to the dead-letter. */
export class RejectedMessageException extends Error {
    constructor(
        readonly errors: MessageValidationError[],
        readonly reasonCode: Exclude<InboundRejectionReasonCode, 'schema_invalid'>,
    ) {
        super('Inbound message rejected by business validation.');
        this.name = 'RejectedMessageException';
    }
}
