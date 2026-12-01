import { ForbiddenException } from '@nestjs/common';

export class KpiRuleEditNotAllowedException extends ForbiddenException {
    constructor(message = 'You are not allowed to edit the rules of this indicator.') {
        super({ message, error: 'KPI_RULE_EDIT_NOT_ALLOWED' });
    }
}
