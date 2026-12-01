import { BadRequestException } from '@nestjs/common';

export class InvalidCoverageRangeException extends BadRequestException {
    constructor() {
        super({ error: 'INVALID_REPORT_DATE_RANGE', message: "The 'from' date must not be after the 'to' date, and the range must not exceed 366 days." });
    }
}
