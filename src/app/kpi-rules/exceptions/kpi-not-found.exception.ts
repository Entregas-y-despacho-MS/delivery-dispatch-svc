import { NotFoundException } from '@nestjs/common';

export class KpiNotFoundException extends NotFoundException {
    constructor() {
        super({ message: 'KPI not found.', error: 'KPI_NOT_FOUND' });
    }
}
