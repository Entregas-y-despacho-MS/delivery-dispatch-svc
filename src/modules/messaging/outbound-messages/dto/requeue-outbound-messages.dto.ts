import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';

/** Largest batch a single call may requeue. */
export const REQUEUE_BATCH_MAX = 200;
/** Batch size when the caller does not say. */
export const REQUEUE_BATCH_DEFAULT = 100;

/** Body of `POST /outbound-messages/requeue`. */
export class RequeueOutboundMessagesDto {
    @ApiPropertyOptional({
        example: 'dispatch.delivery_complaint.updated',
        maxLength: 100,
        description: 'Requeues only the `failed` messages of this type (which is also their topic). Omitted: every `failed` message, whatever its type.',
    })
    @IsOptional()
    @IsString()
    @MaxLength(100)
    @Matches(/^[a-z0-9_.-]+$/, { message: 'type may only contain lowercase letters, digits, dots, underscores and hyphens.' })
    type?: string;

    @ApiPropertyOptional({
        type: 'integer', minimum: 1, maximum: REQUEUE_BATCH_MAX, default: REQUEUE_BATCH_DEFAULT, example: 50,
        description: `Most messages this call requeues, oldest first. The rest stay \`failed\` and are counted in \`remaining\`: call again to continue.`,
    })
    @IsOptional()
    @IsInt()
    @Min(1)
    @Max(REQUEUE_BATCH_MAX)
    limit?: number;
}
