import { Module } from '@nestjs/common';
import { KpiRulesModule } from '../kpi-rules/kpi-rules.module.js';
import { ExecutionIncidentsController } from './controllers/execution-incidents.controller.js';
import { ExecutionIncidentsRepository } from './repositories/execution-incidents.repository.js';
import { ExecutionIncidentsService } from './services/execution-incidents.service.js';

/**
 * ST-385.2 (ES-385): the rate of deliveries executed with an incident and its causal breakdown (`GET /reports/execution-incidents`), read
 * from the views of ST-385.1 and judged with the rule of the indicator (`KpiRulesModule`). Read-only, no table, no cache.
 */
@Module({
    imports: [KpiRulesModule],
    controllers: [ExecutionIncidentsController],
    providers: [ExecutionIncidentsRepository, ExecutionIncidentsService],
    exports: [ExecutionIncidentsService, ExecutionIncidentsRepository],
})
export class ExecutionIncidentsModule {}
