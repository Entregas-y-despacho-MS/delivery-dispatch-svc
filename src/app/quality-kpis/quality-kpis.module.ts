import { Module } from '@nestjs/common';
import { QualityKpisController } from './controllers/quality-kpis.controller.js';
import { ExecutionIncidentsModule } from '../execution-incidents/execution-incidents.module.js';
import { QualityRepository } from './repositories/quality.repository.js';
import { QualityKpisService } from './services/quality-kpis.service.js';

/**
 * ST-300.1 and ST-300.2 (ES-300, Dashboard 4): the calculation of the quality indicators and the endpoint that serves them
 * (`GET /reports/quality`). Read-only, no table, no cache. Its incident rate comes from `ExecutionIncidentsModule` (ST-385.2).
 */
@Module({
    imports: [ExecutionIncidentsModule],
    controllers: [QualityKpisController],
    providers: [QualityRepository, QualityKpisService],
    exports: [QualityKpisService],
})
export class QualityKpisModule {}
