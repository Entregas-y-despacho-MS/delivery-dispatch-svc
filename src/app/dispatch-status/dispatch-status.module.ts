import { Module } from '@nestjs/common';
import { ComplaintCasesModule } from '../../modules/dispatch/complaint-cases/complaint-cases.module.js';
import { DispatchEventsModule } from '../../modules/dispatch/dispatch-events/dispatch-events.module.js';
import { DeliveryEvidencesModule } from '../../modules/dispatch/delivery-evidences/delivery-evidences.module.js';
import { DispatchesModule } from '../../modules/dispatch/dispatches/dispatches.module.js';
import { DispatchStatusPublicationModule } from '../../modules/dispatch/dispatch-status-publication/dispatch-status-publication.module.js';
import { ReturnPickupPublicationModule } from '../../modules/dispatch/return-pickup-publication/return-pickup-publication.module.js';
import { RouteBatchClosingModule } from '../route-batch-closing/route-batch-closing.module.js';
import { DispatchStatusController } from './controllers/dispatch-status.controller.js';
import { DispatchStatusService } from './services/dispatch-status.service.js';

@Module({
    imports: [DispatchesModule, DispatchEventsModule, DeliveryEvidencesModule, DispatchStatusPublicationModule, RouteBatchClosingModule, ComplaintCasesModule, ReturnPickupPublicationModule],
    controllers: [DispatchStatusController],
    providers: [DispatchStatusService],
})
export class DispatchStatusModule {}
