import { ConflictException } from '@nestjs/common';

export class KpiRuleEditorAlreadyRevokedException extends ConflictException {
    constructor(message = 'The permission was already revoked.') {
        super({ message, error: 'KPI_RULE_EDITOR_ALREADY_REVOKED' });
    }
}
