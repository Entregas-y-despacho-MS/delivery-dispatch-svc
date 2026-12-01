import { BadRequestException } from '@nestjs/common';

export class InvalidKpiRuleEditorException extends BadRequestException {
    constructor(message = 'The user cannot be granted permission to edit rules.') {
        super({ message, error: 'INVALID_KPI_RULE_EDITOR' });
    }
}
