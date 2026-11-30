import { BadRequestException, ConflictException } from '@nestjs/common';

export class InvalidExposureRangeException extends BadRequestException {
    constructor() {
        super({ error: 'INVALID_REPORT_DATE_RANGE', message: "The 'from' date must not be after the 'to' date, and the range must not exceed 366 days." });
    }
}

export class DelayCauseNotApplicableException extends ConflictException {
    constructor() {
        super({ error: 'DELAY_CAUSE_NOT_APPLICABLE', message: 'This delivery is not a late delivery assigned to a driver: there is no delay to attribute.' });
    }
}
