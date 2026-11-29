import { Module } from '@nestjs/common';
import { ComplaintCasesModule } from '../../modules/dispatch/complaint-cases/complaint-cases.module.js';
import { DeliveryEvidencesModule } from '../../modules/dispatch/delivery-evidences/delivery-evidences.module.js';
import { DispatchEventsModule } from '../../modules/dispatch/dispatch-events/dispatch-events.module.js';
import { DispatchIncidentsModule as DispatchIncidentsDomainModule } from '../../modules/dispatch/dispatch-incidents/dispatch-incidents.module.js';
import { ReturnPickupPublicationModule } from '../../modules/dispatch/return-pickup-publication/return-pickup-publication.module.js';
import { DispatchIncidentsController } from './dispatch-incidents.controller.js';
import { DispatchIncidentsAppService } from './dispatch-incidents.service.js';

@Module({
    imports: [DispatchIncidentsDomainModule, DeliveryEvidencesModule, DispatchEventsModule, ComplaintCasesModule, ReturnPickupPublicationModule],
    controllers: [DispatchIncidentsController],
    providers: [DispatchIncidentsAppService],
})
export class DispatchIncidentsAppModule {}
