import { Body, Controller, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { CoordinatorOnly } from '../../../../app/auth/decorators/index.js';
import { ApiBadRequest, ApiBadRequests, ApiConflict, ApiForbidden, ApiNotFound, ApiUnauthorized } from '../../../../shared/utils/swagger/index.js';
import { AuditAction } from '../../../audit/admin-audit-events/decorators/audit-action.decorator.js';
import { RequeueOutboundMessagesDto } from '../dto/requeue-outbound-messages.dto.js';
import { RequeuedOutboundMessageDto } from '../dto/requeued-outbound-message.dto.js';
import { RequeuedOutboundMessagesBatchDto } from '../dto/requeued-outbound-messages-batch.dto.js';
import { OutboundMessageRequeueService } from '../services/outbound-message-requeue.service.js';

/**
 * Error dictionary: OUTBOUND_MESSAGE_NOT_FOUND 404, OUTBOUND_MESSAGE_NOT_FAILED 409
 *   INVALID_TOKEN 401, INSUFFICIENT_PERMISSIONS 403
 */
@ApiTags('Outbound messages')
@ApiBearerAuth('access-token')
@Controller('outbound-messages')
export class OutboundMessagesController {
    constructor(private readonly requeueService: OutboundMessageRequeueService) {}

    @Post('requeue')
    @AuditAction('outbound_message.requeued', { entityIdParam: null, bodyFields: ['type', 'limit'], metadata: { operation: 'batch' } })
    @HttpCode(HttpStatus.OK)
    @CoordinatorOnly()
    @ApiOperation({
        summary: 'Requeue the outbound messages that gave up, in a batch (coordinator)',
        description:
            'Puts the oldest `failed` outbox messages back to `pending` (due now, attempts at 0), optionally only those of one `type`, up to `limit` (default 100, max 200). ' +
            'Use it once the common cause of many failures is fixed (a topic created late, a role granted late) instead of requeuing them one by one. ' +
            'Each message is the same one (same `messageId`, same payload, same creation date), exactly as in the individual requeue, so consumers never see a duplicate or a reverted state. ' +
            'Oldest first, so the updates of one complaint go out in the order they were written. `remaining` says how many `failed` messages with the same filter are left: call again while it is above 0. ' +
            'Nothing `failed` is not an error: it answers 200 with `requeued: 0`. If the cause was not fixed the messages give up again within seconds. The action is recorded in the administrative audit trail with the filter used.',
    })
    @ApiOkResponse({ type: RequeuedOutboundMessagesBatchDto, description: 'The messages of the batch are pending again (possibly none).' })
    @ApiBadRequests({ validation: true, example: ['limit must not be greater than 200'] })
    @ApiForbidden({ code: 'INSUFFICIENT_PERMISSIONS', message: 'You do not have permission.' })
    @ApiUnauthorized({ code: 'INVALID_TOKEN', message: 'Invalid or expired token.' })
    async requeueBatch(@Body() dto: RequeueOutboundMessagesDto): Promise<RequeuedOutboundMessagesBatchDto> {
        return await this.requeueService.requeueBatch({ type: dto.type, limit: dto.limit });
    }

    @Post(':messageId/requeue')
    @AuditAction('outbound_message.requeued', { entityIdParam: 'messageId' })
    @HttpCode(HttpStatus.OK)
    @CoordinatorOnly()
    @ApiOperation({
        summary: 'Requeue an outbound message that gave up (coordinator)',
        description:
            'Puts a `failed` outbox message back to `pending`, due now and with its attempts at 0, so the publisher sends it again at its next poll. ' +
            'A message ends `failed` when the broker refuses it for good (for example the topic does not exist or the service account may not publish) or when it ' +
            'could not be published for the whole retry window; the alert shows up in `GET /audit/outbound-message-alerts`. Requeue it once the cause is fixed. ' +
            'It is the same message (same `messageId`, same payload): consumers deduplicate by `messageId` and complaint updates also by `recordVersion`, so a reprocess ' +
            'never duplicates a state and never reverts a newer one. A message that is not `failed` is refused (409): a `pending` one is already being retried and a `sent` one was delivered. ' +
            'If the cause was not fixed the message gives up again within seconds. The action is recorded in the administrative audit trail.',
    })
    @ApiParam({
        name: 'messageId', type: String, format: 'uuid', example: '019aa5d0-1001-7c10-8a11-4b2c9d3e5f01',
        description: 'Outbox message id (UUID v7), as listed by the outbox alerts. Any other value, including a UUID of another version, is a 400.',
    })
    @ApiOkResponse({ type: RequeuedOutboundMessageDto, description: 'The message is pending again.' })
    @ApiBadRequest({ code: 'Bad Request', message: 'Validation failed (uuid v 7 is expected)' })
    @ApiNotFound({ code: 'OUTBOUND_MESSAGE_NOT_FOUND', message: 'Outbound message not found.' })
    @ApiConflict({ code: 'OUTBOUND_MESSAGE_NOT_FAILED', message: 'Only a failed outbound message can be requeued; this one is pending.' })
    @ApiForbidden({ code: 'INSUFFICIENT_PERMISSIONS', message: 'You do not have permission.' })
    @ApiUnauthorized({ code: 'INVALID_TOKEN', message: 'Invalid or expired token.' })
    async requeue(@Param('messageId', new ParseUUIDPipe({ version: '7' })) messageId: string): Promise<RequeuedOutboundMessageDto> {
        return await this.requeueService.requeue(messageId);
    }
}
