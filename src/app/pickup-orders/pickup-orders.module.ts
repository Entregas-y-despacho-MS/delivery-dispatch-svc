import { Module } from '@nestjs/common';
import { RmaPickupIntakeModule } from '../../modules/messaging/rma-pickup-intake/rma-pickup-intake.module.js';
import { DispatchRescheduleModule } from '../dispatch-reschedule/dispatch-reschedule.module.js';
import { DispatchEventsModule } from '../../modules/dispatch/dispatch-events/dispatch-events.module.js';
import { ReturnPickupPublicationModule } from '../../modules/dispatch/return-pickup-publication/return-pickup-publication.module.js';
import { PickupCancellationRequestService } from './pickup-cancellation-request.service.js';
import { PickupOrdersController } from './pickup-orders.controller.js';
import { PickupOrdersService } from './pickup-orders.service.js';

/** ST-81.2 (ES-81, RF-A39): customer pickup orders registered, cancelled and listed from the web. */
@Module({
    imports:     [RmaPickupIntakeModule, DispatchRescheduleModule, DispatchEventsModule, ReturnPickupPublicationModule],
    controllers: [PickupOrdersController],
    providers:   [PickupOrdersService, PickupCancellationRequestService],
})
export class PickupOrdersModule {}
