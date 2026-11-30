import { NotFoundException } from '@nestjs/common';

export class KpiRuleNotFoundException extends NotFoundException {
    constructor(message = 'The indicator has no open rule in that scope.') {
        super({ message, error: 'KPI_RULE_NOT_FOUND' });
    }
}
