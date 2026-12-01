import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { OutboundMessagesController } from './controllers/outbound-messages.controller.js';
import { OutboundMessage } from './entities/outbound-message.entity.js';
import { OutboundMessageRequeueService } from './services/outbound-message-requeue.service.js';
import { OutboxPublisherConfig } from './services/outbox-publisher.config.js';
import { OutboxPublisherService } from './services/outbox-publisher.service.js';
import { OutboxService } from './services/outbox.service.js';

// MessageBus and MessageValidator come from the @Global() MessagingModule.
// ST-299.3: the controller only offers the authorized reprocess of a message that gave up.
@Module({
    imports:     [TypeOrmModule.forFeature([OutboundMessage])],
    controllers: [OutboundMessagesController],
    providers:   [OutboxPublisherConfig, OutboxService, OutboxPublisherService, OutboundMessageRequeueService],
    exports:     [OutboxService, OutboxPublisherService],
})
export class OutboundMessagesModule {}
