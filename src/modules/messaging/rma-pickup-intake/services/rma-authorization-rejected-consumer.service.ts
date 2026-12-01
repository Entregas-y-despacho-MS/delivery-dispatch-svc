import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type { MessageEnvelope } from '../../../../plugins/messaging/envelope/message-envelope.js';
import { InboundMessageTransaction } from '../../../../plugins/messaging/inbound-message-transaction.port.js';
import { MessageBus, type MessageHandlingResult } from '../../../../plugins/messaging/message-bus.port.js';
import { RmaAuthorizationService, type RmaAuthorizationRejectedData } from './rma-authorization.service.js';

export const INVENTORY_RETURN_AUTHORIZATION_REJECTED_TOPIC = 'inventory.return.authorization_rejected';

/**
 * ST-308.3 (ES-308) — Inventory rejected the RMA authorization a complaint asked for. The decision is stored on the case
 * (status, reason, instant and version) and CRM is told in the same transaction; no pickup is created. The message is
 * ordered by `recordVersion` per `authorizationRequestId`, and a request that was approved cannot be rejected afterwards.
 */
@Injectable()
export class RmaAuthorizationRejectedConsumer implements OnModuleInit {
    private readonly logger = new Logger(RmaAuthorizationRejectedConsumer.name);

    constructor(
        private readonly bus: MessageBus,
        private readonly transaction: InboundMessageTransaction,
        private readonly authorizations: RmaAuthorizationService,
    ) {}

    async onModuleInit(): Promise<void> {
        await this.bus.subscribe(INVENTORY_RETURN_AUTHORIZATION_REJECTED_TOPIC, (envelope) => this.handle(envelope));
    }

    private async handle(envelope: MessageEnvelope): Promise<MessageHandlingResult> {
        const data = envelope.data as unknown as RmaAuthorizationRejectedData;
        let outcome: 'recorded' | 'updated' | 'ignored' | undefined;

        const result = await this.transaction.process(envelope, data.authorizationRequestId, async (options) => {
            outcome = await this.authorizations.recordRejection(data, options);
        });

        if (result === 'duplicate') this.logger.debug(`Ignored repeated rejection of ${data.authorizationRequestId}.`);
        else this.logger.debug(`Rejection of ${data.authorizationRequestId} v${data.recordVersion}: ${outcome}.`);
        return result;
    }
}
