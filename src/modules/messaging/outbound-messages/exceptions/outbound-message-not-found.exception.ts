import { NotFoundException } from '@nestjs/common';

export class OutboundMessageNotFoundException extends NotFoundException {
    constructor() {
        super({ message: 'Outbound message not found.', error: 'OUTBOUND_MESSAGE_NOT_FOUND' });
    }
}
