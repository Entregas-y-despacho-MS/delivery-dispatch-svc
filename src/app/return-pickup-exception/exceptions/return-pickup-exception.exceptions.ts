import { ConflictException, UnprocessableEntityException } from '@nestjs/common';

/** 409 with a code of this endpoint (`eventId` or `incidentId` reused, not a return pickup, a status that cannot report). */
export class ReturnPickupExceptionConflictException extends ConflictException {
    constructor(code: string, message: string) { super({ message, error: code }); }
}

/** 422 with a code of this endpoint (items, evidence, reason or time that do not fit what Inventory's contract needs). */
export class ReturnPickupExceptionInvalidException extends UnprocessableEntityException {
    constructor(code: string, message: string) { super({ message, error: code }); }
}
