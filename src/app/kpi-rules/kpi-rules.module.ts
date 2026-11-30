import { Module } from '@nestjs/common';
import { KpiRulesController } from './controllers/kpi-rules.controller.js';
import { KpiRulesRepository } from './repositories/kpi-rules.repository.js';
import { KpiRulesService } from './services/kpi-rules.service.js';

/**
 * ST-388.2 (ES-388): rules of the seven indicators (targets, limits, minimum sample, alerts) with validity and history, and the
 * semantic status computed from them. The tables are those of ST-388.1 in `delivery-dispatch-db`; they are read with SQL, not mapped.
 */
@Module({
    controllers: [KpiRulesController],
    providers: [KpiRulesRepository, KpiRulesService],
    exports: [KpiRulesService],
})
export class KpiRulesModule {}
