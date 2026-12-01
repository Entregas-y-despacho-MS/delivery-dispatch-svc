import { Injectable, OnModuleInit } from '@nestjs/common';
import { ScheduledTaskRegistry } from '../scheduler/services/scheduled-task-registry.service.js';
import { ConfirmationSnapshotService } from './services/confirmation-snapshot.service.js';

/** Name of the task of the confirmation cutoff (also its lock key and the prefix of its occurrence). It has no manual endpoint. */
export const CONFIRMATION_SNAPSHOT_TASK = 'planning-confirmation-snapshot';

@Injectable()
export class ConfirmationSnapshotTask implements OnModuleInit {
    constructor(
        private readonly registry: ScheduledTaskRegistry,
        private readonly snapshot: ConfirmationSnapshotService,
    ) {}

    onModuleInit(): void {
        this.registry.register({
            name: CONFIRMATION_SNAPSHOT_TASK,
            schedule: { kind: 'time', settingKey: 'final_review_end_time' },
            run: async (context) => await this.snapshot.run(context),
        });
    }
}
