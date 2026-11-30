import { BadRequestException } from '@nestjs/common';

export class InvalidKpiRuleScopeException extends BadRequestException {
    constructor(message = 'The scope of the rule is not valid.') {
        super({ message, error: 'INVALID_KPI_RULE_SCOPE' });
    }
}
