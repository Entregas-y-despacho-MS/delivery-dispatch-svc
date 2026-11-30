import { BadRequestException } from '@nestjs/common';

export class InvalidKpiRuleLimitsException extends BadRequestException {
    constructor(message = 'The limits of the rule are not valid for this indicator.') {
        super({ message, error: 'INVALID_KPI_RULE_LIMITS' });
    }
}
