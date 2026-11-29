import { ConflictException } from '@nestjs/common';

/**
 * 409: the pickup belongs to an RMA that Inventory approved, so Despachos cannot cancel it by itself: it asks Inventory
 * (`POST /pickup-orders/:id/cancel-request`) and the pickup is cancelled when `inventory.return.cancelled` arrives (ST-308.4).
 */
export class RmaCancellationRequiresInventoryException extends ConflictException {
    constructor() {
        super({
            message: 'This pickup order belongs to an RMA approved by Inventory: ask Inventory to cancel it with POST /pickup-orders/:id/cancel-request. It is cancelled when Inventory confirms.',
            error:   'RMA_CANCELLATION_REQUIRES_INVENTORY',
        });
    }
}

/** 409: a cancellation can only be asked for a pickup order of an approved RMA of a complaint. */
export class RmaCancellationNotRequestableException extends ConflictException {
    constructor() {
        super({
            message: 'Only a pickup order of an RMA approved for a complaint can ask Inventory to cancel it. Any other pickup order is cancelled with PATCH /pickup-orders/:id/cancel.',
            error:   'RMA_CANCELLATION_NOT_REQUESTABLE',
        });
    }
}
