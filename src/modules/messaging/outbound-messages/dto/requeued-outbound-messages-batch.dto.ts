import { ApiProperty } from '@nestjs/swagger';

/** One message that a batch requeue put back to `pending`. */
export class RequeuedBatchItemDto {
    @ApiProperty({ format: 'uuid', example: '019aa5d0-1001-7c10-8a11-4b2c9d3e5f01', description: 'Id of the outbox message. It is the same one that was queued: a requeue never creates a second message.' })
    messageId!: string;

    @ApiProperty({ example: 'dispatch.delivery_complaint.updated', description: 'Event type, which is also the topic the message is published to.' })
    type!: string;

    @ApiProperty({ type: 'integer', example: 1, description: 'Publish attempts the message had made when it was requeued. The counter starts again from 0.' })
    previousAttempts!: number;

    @ApiProperty({ type: String, nullable: true, example: '5 NOT_FOUND: topic does not exist', description: 'Sanitized reason of the last failed attempt (first line of the broker error, at most 500 characters), kept as history. `null` if none was recorded.' })
    lastError!: string | null;
}

/** Result of `POST /outbound-messages/requeue`. */
export class RequeuedOutboundMessagesBatchDto {
    @ApiProperty({ type: 'integer', example: 2, description: 'How many messages this call put back to `pending`. `0` when no `failed` message matched.' })
    requeued!: number;

    @ApiProperty({ type: 'integer', example: 0, description: 'How many `failed` messages that match the same filter are still `failed` after this call (the batch limit left them out, or another call took them). Call again while it is above 0.' })
    remaining!: number;

    @ApiProperty({ type: String, format: 'date-time', example: '2026-11-30T15:20:00.000Z', description: 'When the batch was requeued (UTC). Every message of the batch shares it.' })
    requeuedAt!: Date;

    @ApiProperty({ type: [RequeuedBatchItemDto], description: 'The requeued messages, oldest first.' })
    messages!: RequeuedBatchItemDto[];
}
