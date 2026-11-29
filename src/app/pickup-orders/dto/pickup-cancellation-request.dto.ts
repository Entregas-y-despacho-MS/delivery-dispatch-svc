import { ApiProperty } from '@nestjs/swagger';

export class PickupCancellationRequestDto {
    @ApiProperty({ type: 'integer', example: 42, description: 'Id of the pickup order whose cancellation was asked for' })
    dispatchId!: number;

    @ApiProperty({ type: String, example: 'cancel_pending', description: 'State of the cancellation of the RMA: always `cancel_pending`. The pickup order is **not** cancelled yet: it is when Inventory confirms with `inventory.return.cancelled`' })
    cancellationStatus!: string;

    @ApiProperty({ type: String, example: 'pickup_scheduled', description: 'Status the pickup order has now; the request does not change it' })
    pickupStatus!: string;

    @ApiProperty({ type: String, format: 'uuid', example: '0199f8c0-0000-7000-8000-0000000000bb', description: 'Id of the request sent to Inventory (`dispatch.return_authorization.cancel_requested`); Inventory echoes it when it confirms' })
    cancellationRequestId!: string;

    @ApiProperty({ type: String, example: 'COORD_CANCELLED', description: 'Coded cause sent to Inventory. The free-text `reason` of the coordinator stays in the audit event of the pickup order and is never sent' })
    reasonCode!: string;

    @ApiProperty({ type: String, format: 'date-time', example: '2026-11-29T15:00:00.000Z', description: 'Moment the cancellation was asked for' })
    requestedAt!: string;

    @ApiProperty({ type: Boolean, example: false, description: '`true` when the cancellation had already been asked for: nothing new was sent and this is the original request' })
    alreadyRequested!: boolean;
}
