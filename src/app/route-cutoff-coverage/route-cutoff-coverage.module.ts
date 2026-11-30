import { Module } from '@nestjs/common';
import { KpiRulesModule } from '../kpi-rules/kpi-rules.module.js';
import { ConfirmationSnapshotTask } from './confirmation-snapshot.task.js';
import { RouteCutoffCoverageController } from './controllers/route-cutoff-coverage.controller.js';
import { ConfirmationSnapshotRepository } from './repositories/confirmation-snapshot.repository.js';
import { RouteCutoffCoverageRepository } from './repositories/route-cutoff-coverage.repository.js';
import { ConfirmationSnapshotService } from './services/confirmation-snapshot.service.js';
import { RouteCutoffCoverageService } from './services/route-cutoff-coverage.service.js';

/**
 * Share of eligible dispatches with a confirmed route at the confirmation deadline. A scheduled task
 * freezes the cutoff of each route day; the report and the queue without a route read only those rows.
 */
@Module({
    imports: [KpiRulesModule],
    controllers: [RouteCutoffCoverageController],
    providers: [
        ConfirmationSnapshotRepository, ConfirmationSnapshotService, ConfirmationSnapshotTask,
        RouteCutoffCoverageRepository, RouteCutoffCoverageService,
    ],
})
export class RouteCutoffCoverageModule {}
