import { BadRequestException } from '@nestjs/common';

export class InvalidKpiRuleDateException extends BadRequestException {
    constructor(message = 'The validity date of the rule is not valid.') {
        super({ message, error: 'INVALID_KPI_RULE_DATE' });
    }
}
