import { Injectable, OnModuleInit } from '@nestjs/common';
import { KPI_EVENT_ALERTS_TASK } from '../scheduler/scheduled-task-names.js';
import { ScheduledTaskRegistry } from '../scheduler/services/scheduled-task-registry.service.js';
import { KpiEventAlertsService } from './services/kpi-event-alerts.service.js';

/**
 * Registers the evaluator of the extra alerts of the KPI rules (ST-388.2, ES-388) in the scheduler. Every five minutes: the windows
 * are measured in days, so a finer pace would only repeat the same count.
 */
@Injectable()
export class KpiEventAlertsTask implements OnModuleInit {
    constructor(
        private readonly registry: ScheduledTaskRegistry,
        private readonly evaluation: KpiEventAlertsService,
    ) {}

    onModuleInit(): void {
        this.registry.register({
            name: KPI_EVENT_ALERTS_TASK,
            schedule: { kind: 'every-minutes', minutes: 5 },
            run: async () => await this.evaluation.evaluate(),
        });
    }
}
