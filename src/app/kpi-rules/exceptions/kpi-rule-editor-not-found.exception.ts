import { NotFoundException } from '@nestjs/common';

export class KpiRuleEditorNotFoundException extends NotFoundException {
    constructor(message = 'Permission to edit rules not found.') {
        super({ message, error: 'KPI_RULE_EDITOR_NOT_FOUND' });
    }
}
