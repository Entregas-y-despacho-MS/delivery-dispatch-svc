import { Body, Controller, HttpCode, HttpStatus, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { DriverOnly } from '../auth/decorators/index.js';
import { CurrentUser } from '../../shared/decorators/current-user.decorator.js';
import { ParseIdPipe } from '../../shared/pipes/index.js';
import { ApiBadRequests, ApiConflict, ApiForbidden, ApiIdParam, ApiNotFound, ApiUnauthorized, ApiUnprocessableEntity } from '../../shared/utils/swagger/index.js';
import { ReportReturnPickupExceptionDto } from './dto/report-return-pickup-exception.dto.js';
import { ReturnPickupExceptionResponseDto } from './dto/return-pickup-exception-response.dto.js';
import { ReturnPickupExceptionService } from './return-pickup-exception.service.js';

/**
 * Error dictionary: VALIDATION_FAILED 400, INVALID_TOKEN 401, INSUFFICIENT_PERMISSIONS 403, DISPATCH_NOT_FOUND 404,
 * DISPATCH_NOT_RETURN_PICKUP 409, RETURN_PICKUP_HAS_NO_RMA 409, RETURN_PICKUP_EXCEPTION_NOT_ALLOWED 409, EVENT_ID_ALREADY_USED 409,
 * INCIDENT_ID_ALREADY_USED 409, INCIDENT_REASON_NOT_FOUND 404, RETURN_PICKUP_EXCEPTION_ITEMS_INVALID 422,
 * RETURN_PICKUP_EXCEPTION_EVIDENCE_INVALID 422, RETURN_PICKUP_EXCEPTION_REASON_INVALID 422, RETURN_PICKUP_EXCEPTION_TIME_INVALID 422
 */
@ApiTags('Dispatches')
@ApiBearerAuth('access-token')
@Controller('dispatches')
export class ReturnPickupExceptionController {
    constructor(private readonly exceptions: ReturnPickupExceptionService) {}

    @Post(':id/return-pickup/exception')
    @HttpCode(HttpStatus.OK)
    @DriverOnly()
    @ApiIdParam('Dispatch')
    @ApiOperation({
        summary: 'Report that the packages or quantities of a customer return pickup do not match the RMA',
        description: 'The assigned driver reports the difference he found with the customer: which packages or products (each by exactly one of `packageId` and `itemCode`, none repeated, with an expected and an observed quantity that really differ; a `packageId` must be one of the packages registered for the pickup when it has any), the incident reason of the catalog, photos or signatures already uploaded for this dispatch, and what Despachos needs to go on (`await_new_instructions` or `request_cancellation`). It registers the incident in Despachos and queues `dispatch.return_pickup.exception_reported` to Inventory in the same transaction, so the app never waits for the broker. **The pickup does not change status**: what was not collected is not marked as collected and nothing is cancelled; the flow waits for Inventory\'s instruction (a new version of the RMA or its cancellation) and the coordinators are alerted. Until that newer version arrives, the pickup cannot be registered as collected nor as arrived at the warehouse (409 RETURN_PICKUP_AWAITING_INSTRUCTION). Allowed while the pickup is `in_transit` or `picked_up_in_transit`; a pickup registered by hand has no RMA and answers 409. `eventId` makes retries idempotent: a retry answers the original result (`alreadyReported: true`) and sends nothing more.',
    })
    @ApiOkResponse({ type: ReturnPickupExceptionResponseDto, description: 'The exception was reported (or this eventId was already processed; the original result is returned).' })
    @ApiBadRequests({ validation: true, id: true, example: ['eventId must be a UUID', 'items must contain at least 1 elements'] })
    @ApiUnauthorized({ code: 'INVALID_TOKEN', message: 'Invalid or expired token.' })
    @ApiForbidden({ code: 'INSUFFICIENT_PERMISSIONS', message: 'Dispatch is not assigned to your route.' })
    @ApiNotFound(
        { code: 'DISPATCH_NOT_FOUND', message: 'Dispatch not found.' },
        { code: 'INCIDENT_REASON_NOT_FOUND', message: 'Incident reason not found.' },
    )
    @ApiConflict(
        { code: 'DISPATCH_NOT_RETURN_PICKUP', message: 'This endpoint only applies to a customer return pickup (warehouse_return_pickup).' },
        { code: 'RETURN_PICKUP_HAS_NO_RMA', message: 'A pickup registered by hand has no RMA: there is nobody in Inventory to tell about a difference.' },
        { code: 'RETURN_PICKUP_EXCEPTION_NOT_ALLOWED', message: 'A difference can only be reported while the pickup is in_transit or picked_up_in_transit (current status: assigned).' },
        { code: 'EVENT_ID_ALREADY_USED', message: 'This eventId was already used for another event.' },
        { code: 'INCIDENT_ID_ALREADY_USED', message: 'This incidentId was already used for another incident.' },
    )
    @ApiUnprocessableEntity(
        { code: 'RETURN_PICKUP_EXCEPTION_ITEMS_INVALID', message: 'items[0] has no difference: expectedQuantity and observedQuantity are equal. (Also: must have exactly one of packageId and itemCode; is repeated; packageId X is not one of the packages of this pickup.)' },
        { code: 'RETURN_PICKUP_EXCEPTION_EVIDENCE_INVALID', message: 'evidenceIds must reference photos or signatures already registered for this dispatch (<evidenceId>).' },
        { code: 'RETURN_PICKUP_EXCEPTION_REASON_INVALID', message: 'The incident reason cannot be sent to Inventory: it does not fit its reason-code format.' },
        { code: 'RETURN_PICKUP_EXCEPTION_TIME_INVALID', message: 'occurredAt is in the future or more than 30 days old. Check the device clock.' },
    )
    async report(
        @Param('id', ParseIdPipe) dispatchId: number,
        @CurrentUser('id') driverId: number,
        @Body() dto: ReportReturnPickupExceptionDto,
    ): Promise<ReturnPickupExceptionResponseDto> {
        return await this.exceptions.report(dispatchId, driverId, dto);
    }
}
