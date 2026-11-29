import { Module } from '@nestjs/common';
import { OutboundMessagesModule } from '../../messaging/outbound-messages/outbound-messages.module.js';
import { ReturnPickupPublicationService } from './return-pickup-publication.service.js';

/** ST-308.4: what Despachos tells Inventory about a return pickup, queued in the outbox. */
@Module({
    imports: [OutboundMessagesModule],
    providers: [ReturnPickupPublicationService],
    exports: [ReturnPickupPublicationService],
})
export class ReturnPickupPublicationModule {}
