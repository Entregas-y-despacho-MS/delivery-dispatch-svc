import { InternalServerErrorException } from '@nestjs/common';

/**
 * The outbox already held an update for this case and version. The counter of the case is reserved under the row lock, so
 * this means the counter fell behind what was queued: it fails (and rolls back the change) instead of dropping the update.
 */
export class ComplaintUpdateNotQueuedException extends InternalServerErrorException {
    constructor() {
        super({
            message: 'The update of the complaint could not be queued because that message or that version of the case was already queued.',
            error: 'COMPLAINT_UPDATE_NOT_QUEUED',
        });
    }
}
