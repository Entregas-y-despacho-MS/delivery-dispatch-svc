import { BadRequestException } from '@nestjs/common';

export class InvalidKpiRuleAlertException extends BadRequestException {
    constructor(message = 'The extra alert is not valid.') {
        super({ message, error: 'INVALID_KPI_RULE_ALERT' });
    }
}
