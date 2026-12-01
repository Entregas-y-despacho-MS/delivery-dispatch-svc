import { Module } from '@nestjs/common';
import { DeliveryEvidencesModule } from '../../modules/dispatch/delivery-evidences/delivery-evidences.module.js';
import { DispatchEventsModule } from '../../modules/dispatch/dispatch-events/dispatch-events.module.js';
import { DispatchIncidentsModule } from '../../modules/dispatch/dispatch-incidents/dispatch-incidents.module.js';
import { ReturnPickupPublicationModule } from '../../modules/dispatch/return-pickup-publication/return-pickup-publication.module.js';
import { ReturnPickupExceptionController } from './return-pickup-exception.controller.js';
import { ReturnPickupExceptionService } from './return-pickup-exception.service.js';

/** ST-308.4 (ES-308, RF-U23): the driver reports a difference between what a return pickup should collect and what he found. */
@Module({
    imports:     [DispatchEventsModule, DeliveryEvidencesModule, DispatchIncidentsModule, ReturnPickupPublicationModule],
    controllers: [ReturnPickupExceptionController],
    providers:   [ReturnPickupExceptionService],
})
export class ReturnPickupExceptionModule {}
