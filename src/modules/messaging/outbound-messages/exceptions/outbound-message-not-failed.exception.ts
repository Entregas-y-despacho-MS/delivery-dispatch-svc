import { ConflictException } from '@nestjs/common';

/** Only a message that gave up (`failed`) is requeued: a `pending` one is already being retried and a `sent` one was delivered. */
export class OutboundMessageNotFailedException extends ConflictException {
    constructor(status: string) {
        super({
            message: `Only a failed outbound message can be requeued; this one is ${status}.`,
            error: 'OUTBOUND_MESSAGE_NOT_FAILED',
        });
    }
}
