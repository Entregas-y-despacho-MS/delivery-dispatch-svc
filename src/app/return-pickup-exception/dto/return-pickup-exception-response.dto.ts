import { ApiProperty } from '@nestjs/swagger';
import { RETURN_PICKUP_EXCEPTION_NEXT_STEPS, type ReturnPickupExceptionNextStep } from './report-return-pickup-exception.dto.js';

export class ReturnPickupExceptionResponseDto {
    @ApiProperty({ type: 'integer', example: 42, description: 'Return pickup the exception is about' })
    dispatchId!: number;

    @ApiProperty({ format: 'uuid', example: '01933b6e-7f2a-7c3d-9a1b-2f8e6c4d5a31', description: 'Incident registered in Despachos and sent to Inventory' })
    incidentId!: string;

    @ApiProperty({ type: String, example: 'in_transit', description: 'Status of the pickup order: **unchanged**. What was not collected is not marked as collected, and nothing is cancelled' })
    status!: string;

    @ApiProperty({ type: 'integer', example: 3, description: '`recordVersion` of the message to Inventory: the sequence of the pickup, shared with `dispatch.return_pickup.status_changed`' })
    recordVersion!: number;

    @ApiProperty({ enum: RETURN_PICKUP_EXCEPTION_NEXT_STEPS, example: 'await_new_instructions', description: 'What Despachos told Inventory it needs to go on' })
    nextStep!: ReturnPickupExceptionNextStep;

    @ApiProperty({ type: Boolean, example: false, description: '`true` when this `eventId` had already been processed: the original result is returned and nothing new was recorded or sent' })
    alreadyReported!: boolean;
}
