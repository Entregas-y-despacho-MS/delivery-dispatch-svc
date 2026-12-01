import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DISPATCH_STATUS_CHANGED_EVENT } from '../../../../app/dispatch-status/dispatch-status-changed.event.js';
import type { MessageEnvelope } from '../../../../plugins/messaging/envelope/message-envelope.js';
import { InboundMessageTransaction } from '../../../../plugins/messaging/inbound-message-transaction.port.js';
import { MessageBus, type MessageHandlingResult } from '../../../../plugins/messaging/message-bus.port.js';
import type { RmaPickupRequestedData } from '../domain/rma-pickup-message.types.js';
import { RmaSyncStatePort } from '../ports/rma-sync-state.port.js';
import { DISPATCH_CHANGE_REQUIRES_ATTENTION } from '../../sales-order-intake/services/dispatch-change-events.service.js';
import { PickupOrderService, type RmaPickupOutcome } from './pickup-order.service.js';
import { RmaAuthorizationService } from './rma-authorization.service.js';

export const INVENTORY_RETURN_REQUESTED_TOPIC = 'inventory.return.requested';

@Injectable()
export class RmaPickupConsumer implements OnModuleInit {
    private readonly logger = new Logger(RmaPickupConsumer.name);

    constructor(
        private readonly bus: MessageBus,
        private readonly transaction: InboundMessageTransaction,
        private readonly syncStates: RmaSyncStatePort,
        private readonly pickups: PickupOrderService,
        private readonly events: EventEmitter2,
        private readonly authorizations: RmaAuthorizationService,
    ) {}

    async onModuleInit(): Promise<void> {
        await this.bus.subscribe(INVENTORY_RETURN_REQUESTED_TOPIC, (envelope) => this.handle(envelope));
    }

    /**
     * ST-308.3: the approval of an RMA creates its single pickup the first time and updates that same stop in later versions.
     * Version 2 is correlated with the complaint case by `authorizationRequestId` (unknown or ambiguous → rejected, nothing
     * written); version 1 only serves RMA flows that did not come from a complaint. A version that is not newer than the one
     * stored for the RMA changes nothing.
     */
    private async handle(envelope: MessageEnvelope): Promise<MessageHandlingResult> {
        const data = envelope.data as unknown as RmaPickupRequestedData;
        const { rmaId, recordVersion } = data;
        let applied: RmaPickupOutcome | undefined;
        let cancelledBeforePickup = false;

        const result = await this.transaction.process(envelope, rmaId, async (options) => {
            const current = await this.syncStates.find(rmaId, options);
            if (recordVersion <= (current?.lastRecordVersion ?? 0)) return;

            const complaint = await this.authorizations.correlateApproval(envelope.schemaVersion, data, options);
            // A case cancelled before it ever had a pickup stays without one, whatever version of the approval arrives later.
            if (complaint?.authorizationStatus === 'cancelled' && !(await this.authorizations.pickupExists(rmaId, options))) {
                await this.syncStates.save({ rmaId, lastRecordVersion: recordVersion }, options);
                cancelledBeforePickup = true;
                return;
            }
            applied = await this.pickups.applyFromRma(data, options);
            if (complaint) await this.authorizations.recordApproval(complaint, data, applied.dispatchId, options);
            await this.syncStates.save({ rmaId, lastRecordVersion: recordVersion }, options);
        });

        if (result === 'duplicate') {
            this.logger.debug(`Ignored repeated RMA ${rmaId}.`);
            return result;
        }
        if (cancelledBeforePickup) {
            this.logger.debug(`Ignored RMA ${rmaId} v${recordVersion}: it was cancelled before having a pickup.`);
            return result;
        }
        if (!applied) {
            this.logger.debug(`Ignored RMA ${rmaId}: recordVersion ${recordVersion} is not newer.`);
            return result;
        }

        this.logger.debug(`RMA ${rmaId} v${recordVersion}: ${applied.kind} on dispatch ${applied.dispatchId} (${applied.status}).`);
        if (applied.kind === 'created') this.emitStatus(applied.dispatchId, applied.status, applied.status, 0);
        else if (applied.kind === 'updated' && applied.previousStatus !== applied.status) {
            this.emitStatus(applied.dispatchId, applied.status, applied.previousStatus, applied.version);
        } else if (applied.kind === 'attention_required') {
            // The stop is already planned or on its way: the coordinators must hear about the change on the web.
            this.emitAttention(applied.dispatchId, data.updatedAt);
        }
        return result;
    }

    private emitAttention(dispatchId: number, receivedAt: string): void {
        try {
            this.events.emit(DISPATCH_CHANGE_REQUIRES_ATTENTION, { dispatchId, source: 'inventory', changeType: 'order_changed', receivedAt });
        } catch (error) {
            // The alert is already committed; a failing listener must not turn the message into a retry.
            this.logger.error(
                `A listener of ${DISPATCH_CHANGE_REQUIRES_ATTENTION} failed for dispatch ${dispatchId}: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }

    private emitStatus(dispatchId: number, status: string, previousStatus: string, version: number): void {
        try {
            this.events.emit(DISPATCH_STATUS_CHANGED_EVENT, {
                dispatchId,
                status,
                previousStatus,
                version,
                updatedAt: new Date().toISOString(),
            });
        } catch (error) {
            // The dispatch is already committed; a failing listener must not turn the message into a retry.
            this.logger.error(
                `A listener of ${DISPATCH_STATUS_CHANGED_EVENT} failed for dispatch ${dispatchId}: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }
}
