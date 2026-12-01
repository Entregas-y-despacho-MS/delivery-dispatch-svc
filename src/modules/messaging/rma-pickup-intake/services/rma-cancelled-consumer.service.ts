import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DISPATCH_STATUS_CHANGED_EVENT } from '../../../../app/dispatch-status/dispatch-status-changed.event.js';
import type { MessageEnvelope } from '../../../../plugins/messaging/envelope/message-envelope.js';
import { InboundMessageTransaction } from '../../../../plugins/messaging/inbound-message-transaction.port.js';
import { MessageBus, type MessageHandlingResult } from '../../../../plugins/messaging/message-bus.port.js';
import type { RmaPickupCancelledData } from '../domain/rma-pickup-message.types.js';
import { RmaSyncStatePort } from '../ports/rma-sync-state.port.js';
import { DISPATCH_CHANGE_REQUIRES_ATTENTION } from '../../sales-order-intake/services/dispatch-change-events.service.js';
import { PickupOrderService, type RmaPickupCancelOutcome } from './pickup-order.service.js';
import { RmaAuthorizationService } from './rma-authorization.service.js';

export const INVENTORY_RETURN_CANCELLED_TOPIC = 'inventory.return.cancelled';

/**
 * ST-308.3 (ES-308) — Inventory confirms the cancellation of an approved RMA. Only this message cancels the stop: Dispatch
 * asking for a cancellation (ST-308.4) changes nothing by itself.
 * It shares the version sequence of `inventory.return.requested` (`rma_sync_states`), so a cancellation that is not newer than
 * the last version of the RMA changes nothing, and a later `requested` never reopens the stop. The stop is cancelled only if
 * it has not left yet; otherwise it is left as it is and the coordinator is alerted. In both cases the case ends `cancelled`
 * and CRM is told, because the RMA is cancelled by Inventory either way.
 * One that arrives before the approval it cancels, naming its authorization request, closes the case as well: its version is
 * stored, so the late approval creates no pickup.
 */
@Injectable()
export class RmaCancelledConsumer implements OnModuleInit {
    private readonly logger = new Logger(RmaCancelledConsumer.name);

    constructor(
        private readonly bus: MessageBus,
        private readonly transaction: InboundMessageTransaction,
        private readonly syncStates: RmaSyncStatePort,
        private readonly pickups: PickupOrderService,
        private readonly events: EventEmitter2,
        private readonly authorizations: RmaAuthorizationService,
    ) {}

    async onModuleInit(): Promise<void> {
        await this.bus.subscribe(INVENTORY_RETURN_CANCELLED_TOPIC, (envelope) => this.handle(envelope));
    }

    private async handle(envelope: MessageEnvelope): Promise<MessageHandlingResult> {
        const data = envelope.data as unknown as RmaPickupCancelledData;
        const { rmaId, recordVersion } = data;
        let outcome: RmaPickupCancelOutcome | undefined;
        let early = false;

        const result = await this.transaction.process(envelope, rmaId, async (options) => {
            const current = await this.syncStates.find(rmaId, options);
            if (recordVersion <= (current?.lastRecordVersion ?? 0)) return;

            const complaint = await this.authorizations.correlateCancellation(data, options);
            // Linked to its case only by the authorization request: the approval has not arrived, so there is no pickup to cancel.
            if (complaint && complaint.rmaId === null) {
                await this.authorizations.recordEarlyCancellation(complaint, data, options);
                await this.syncStates.save({ rmaId, lastRecordVersion: recordVersion }, options);
                early = true;
                return;
            }
            outcome = await this.pickups.cancelFromRma(data, options);
            // Inventory cancelled the RMA, whatever the stop is doing: the case must end `cancelled` and CRM hear it, or the case would
            // stay `approved` / `cancel_pending` for good and the coordinator could not cancel the pickup by hand (the PATCH refuses it
            // for an approved RMA). A stop that is on the street is not touched: the coordinator is alerted and decides.
            if (complaint) await this.authorizations.recordCancellation(complaint, data, outcome.dispatchId, options);
            await this.syncStates.save({ rmaId, lastRecordVersion: recordVersion }, options);
        });

        if (result === 'duplicate') {
            this.logger.debug(`Ignored repeated cancellation of RMA ${rmaId}.`);
            return result;
        }
        if (early) {
            this.logger.debug(`Cancellation of RMA ${rmaId} v${recordVersion} arrived before its approval: the case ends cancelled.`);
            return result;
        }
        if (!outcome) {
            this.logger.debug(`Ignored cancellation of RMA ${rmaId}: recordVersion ${recordVersion} is not newer.`);
            return result;
        }

        this.logger.debug(`Cancellation of RMA ${rmaId} v${recordVersion}: ${outcome.kind} on dispatch ${outcome.dispatchId}.`);
        if (outcome.kind === 'cancelled') this.emitCancelled(outcome.dispatchId, outcome.previousStatus, outcome.version);
        // Inventory cancelled a stop that is already planned or on its way: the coordinators must hear about it on the web.
        else if (outcome.kind === 'attention_required') this.emitAttention(outcome.dispatchId, data.cancelledAt);
        return result;
    }

    private emitAttention(dispatchId: number, receivedAt: string): void {
        try {
            this.events.emit(DISPATCH_CHANGE_REQUIRES_ATTENTION, { dispatchId, source: 'inventory', changeType: 'order_cancelled', receivedAt });
        } catch (error) {
            // The alert is already committed; a failing listener must not turn the message into a retry.
            this.logger.error(
                `A listener of ${DISPATCH_CHANGE_REQUIRES_ATTENTION} failed for dispatch ${dispatchId}: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }

    private emitCancelled(dispatchId: number, previousStatus: string, version: number): void {
        try {
            this.events.emit(DISPATCH_STATUS_CHANGED_EVENT, { dispatchId, status: 'cancelled', previousStatus, version, updatedAt: new Date().toISOString() });
        } catch (error) {
            // The cancellation is already committed; a failing listener must not turn the message into a retry.
            this.logger.error(
                `A listener of ${DISPATCH_STATUS_CHANGED_EVENT} failed for dispatch ${dispatchId}: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }
}
