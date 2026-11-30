import { Module } from '@nestjs/common';
import { KpiRuleEditorsController } from './controllers/kpi-rule-editors.controller.js';
import { KpiRulesController } from './controllers/kpi-rules.controller.js';
import { KpiRuleWritesRepository } from './repositories/kpi-rule-writes.repository.js';
import { KpiRulesRepository } from './repositories/kpi-rules.repository.js';
import { KpiRuleEditingService } from './services/kpi-rule-editing.service.js';
import { KpiRuleEditorsService } from './services/kpi-rule-editors.service.js';
import { KpiRulesService } from './services/kpi-rules.service.js';

/**
 * ST-388.2 (ES-388): rules of the seven indicators (targets, limits, minimum sample, alerts) with validity and history, and the
 * semantic status computed from them. The tables are those of ST-388.1 in `delivery-dispatch-db`; they are read with SQL, not mapped.
 */
@Module({
    // KpiRuleEditorsController first: its `editors` and `my-permissions` routes must not be read as an indicator code.
    controllers: [KpiRuleEditorsController, KpiRulesController],
    providers: [KpiRulesRepository, KpiRuleWritesRepository, KpiRulesService, KpiRuleEditingService, KpiRuleEditorsService],
    exports: [KpiRulesService],
})
export class KpiRulesModule {}
