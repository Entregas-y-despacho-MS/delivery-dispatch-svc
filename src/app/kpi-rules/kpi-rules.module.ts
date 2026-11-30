import { Module } from '@nestjs/common';
import { OperationalAlertsModule } from '../../modules/operational-alerts/operational-alerts.module.js';
import { PickupAppointmentKpiRepository } from '../pickup-appointment-kpi/repositories/pickup-appointment-kpi.repository.js';
import { KpiRuleEditorsController } from './controllers/kpi-rule-editors.controller.js';
import { KpiRulesController } from './controllers/kpi-rules.controller.js';
import { KpiEventAlertsTask } from './kpi-event-alerts.task.js';
import { KpiRuleWritesRepository } from './repositories/kpi-rule-writes.repository.js';
import { KpiRulesRepository } from './repositories/kpi-rules.repository.js';
import { KpiEventAlertsService } from './services/kpi-event-alerts.service.js';
import { KpiEventCounters } from './services/kpi-event-counters.service.js';
import { KpiRuleEditingService } from './services/kpi-rule-editing.service.js';
import { KpiRuleEditorsService } from './services/kpi-rule-editors.service.js';
import { KpiRulesService } from './services/kpi-rules.service.js';

/**
 * ST-388.2 (ES-388): rules of the seven indicators (targets, limits, minimum sample, alerts) with validity and history, the semantic
 * status computed from them and the evaluation of their extra alert. The tables are those of ST-388.1 in `delivery-dispatch-db`; they
 * are read with SQL, not mapped. The alerts are raised through the operational alerts of ES-66.
 */
@Module({
    imports: [OperationalAlertsModule],
    // KpiRuleEditorsController first: its `editors` and `my-permissions` routes must not be read as an indicator code.
    controllers: [KpiRuleEditorsController, KpiRulesController],
    providers: [
        KpiRulesRepository, KpiRuleWritesRepository, KpiRulesService, KpiRuleEditingService, KpiRuleEditorsService,
        KpiEventCounters, KpiEventAlertsService, KpiEventAlertsTask,
        // The extra alert of the pickup indicator counts with the repository of ST-387.2 (not its module: that one imports this one).
        PickupAppointmentKpiRepository,
    ],
    exports: [KpiRulesService],
})
export class KpiRulesModule {}
