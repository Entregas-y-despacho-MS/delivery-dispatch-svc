import { Module } from '@nestjs/common';
import { ConfirmationSnapshotTask } from './confirmation-snapshot.task.js';
import { ConfirmationSnapshotRepository } from './repositories/confirmation-snapshot.repository.js';
import { ConfirmationSnapshotService } from './services/confirmation-snapshot.service.js';

/** A scheduled task freezes the cutoff of the confirmation deadline of each route day. */
@Module({
    providers: [ConfirmationSnapshotRepository, ConfirmationSnapshotService, ConfirmationSnapshotTask],
})
export class RouteCutoffCoverageModule {}
