import { ApiProperty } from '@nestjs/swagger';

/** Result of `POST /outbound-messages/:messageId/requeue`. */
export class RequeuedOutboundMessageDto {
    @ApiProperty({ format: 'uuid', example: '019aa5d0-1001-7c10-8a11-4b2c9d3e5f01', description: 'Id of the outbox message (the `messageId` of the envelope the consumers deduplicate by). It is the same one that was queued: a requeue never creates a second message.' })
    messageId!: string;

    @ApiProperty({ example: 'dispatch.delivery_complaint.updated', description: 'Event type, which is also the topic the message is published to.' })
    type!: string;

    @ApiProperty({ enum: ['pending'], example: 'pending', description: 'Delivery state after the requeue. The publisher picks the message up at its next poll.' })
    status!: 'pending';

    @ApiProperty({ type: 'integer', example: 1, description: 'Publish attempts the message had made when it was requeued. The counter starts again from 0.' })
    previousAttempts!: number;

    @ApiProperty({ type: String, nullable: true, example: '5 NOT_FOUND: topic does not exist', description: 'Sanitized reason of the last failed attempt (first line of the broker error, at most 500 characters), kept as history. `null` if none was recorded.' })
    lastError!: string | null;

    @ApiProperty({ type: String, format: 'date-time', example: '2026-11-29T15:20:00.000Z', description: 'When the message was requeued (UTC).' })
    requeuedAt!: Date;
}
