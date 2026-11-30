import { ConflictException } from '@nestjs/common';

export class KpiRuleEditorAlreadyExistsException extends ConflictException {
    constructor(message = 'The user already has permission to edit the rules of this indicator.') {
        super({ message, error: 'KPI_RULE_EDITOR_ALREADY_EXISTS' });
    }
}
