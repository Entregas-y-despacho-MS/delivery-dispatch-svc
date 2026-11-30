import { ConflictException } from '@nestjs/common';

export class KpiRuleOverlapException extends ConflictException {
    constructor(message = 'The rule overlaps the validity of another version of the same indicator and scope.') {
        super({ message, error: 'KPI_RULE_OVERLAP' });
    }
}
