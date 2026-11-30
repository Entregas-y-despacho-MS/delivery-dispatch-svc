import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuditAction } from '../../../modules/audit/admin-audit-events/decorators/audit-action.decorator.js';
import { CurrentUser } from '../../../shared/decorators/index.js';
import { RoleEnum } from '../../../shared/enums/index.js';
import { ParseIdPipe } from '../../../shared/pipes/index.js';
import { ApiBadRequests, ApiConflict, ApiForbidden, ApiIdParam, ApiNotFound, ApiUnauthorized } from '../../../shared/utils/swagger/index.js';
import { Roles } from '../../auth/decorators/index.js';
import { ExposureFiltersParamsDto, ExposurePageParamsDto, VoidVehicleFailureDto } from '../dto/fleet-exposure-params.dto.js';
import { FleetFailureEventsDto, FleetFailureReportDto, FleetVehiclesDto, VehicleFailureVoidedDto } from '../dto/fleet-exposure-response.dto.js';
import { FleetFailuresService } from '../services/fleet-failures.service.js';

const RANGE_ERROR = { code: 'INVALID_REPORT_DATE_RANGE', message: "The 'from' date must not be after the 'to' date, and the range must not exceed 366 days." };

/**
 * Error dictionary:
 *   INVALID_REPORT_DATE_RANGE      400 — `from` is after `to`, or the range exceeds 366 days.
 *   VEHICLE_FAILURE_NOT_FOUND      404 — No failure with the given id.
 *   VEHICLE_FAILURE_ALREADY_VOIDED 409 — A failure is voided only once.
 *   INVALID_TOKEN                  401 — JWT is missing, malformed, or expired.
 *   INSUFFICIENT_PERMISSIONS       403 — Only the coordinator and the supervisor (root bypasses).
 */
@ApiTags('Fleet failures')
@ApiBearerAuth('access-token')
@Controller()
export class FleetFailuresController {
    constructor(private readonly failures: FleetFailuresService) {}

    @Get('reports/fleet-failures')
    @Roles(RoleEnum.COORDINATOR, RoleEnum.SUPERVISOR)
    @ApiOperation({
        summary: 'Mechanical breakdowns per 100 vehicle-days',
        description: 'Valid mechanical breakdowns that happened during an operation, over the vehicle-days really operated (one per vehicle and day with a route started) × 100. Accidents, routine maintenance, voided failures and breakdowns outside an operation are returned apart in `leftOut`. Without vehicle-days the value is `null` (`nd`), never 0. `evaluation` is the status the KPI rule of the last day of the range gives, with its minimum sample. `trend` splits the same figures by week or day.',
    })
    @ApiBadRequests({ validation: true, errors: [RANGE_ERROR], example: ["The 'shift' parameter must be one of: morning, afternoon."] })
    @ApiOkResponse({ type: FleetFailureReportDto, description: 'The rate, its counts, what was left out, the status and the trend' })
    @ApiUnauthorized({ code: 'INVALID_TOKEN', message: 'Invalid or expired token.' })
    @ApiForbidden({ code: 'INSUFFICIENT_PERMISSIONS', message: 'You do not have permission to perform this action.' })
    async report(@Query() params: ExposureFiltersParamsDto): Promise<FleetFailureReportDto> {
        return await this.failures.report(params);
    }

    @Get('reports/fleet-failures/vehicles')
    @Roles(RoleEnum.COORDINATOR, RoleEnum.SUPERVISOR)
    @ApiOperation({
        summary: 'Failures and exposure of each plate',
        description: 'The vehicles that operated in the range, ordered by plate, with their vehicle-days, breakdowns by severity, last breakdown, last maintenance and whether an inspection alert is open. Each plate has its own `evaluation`, with its vehicle-days as the sample: under the minimum of the KPI rule it is `no_data` (`sample_below_minimum`) and its `value` must not be compared with others.',
    })
    @ApiBadRequests({ validation: true, errors: [RANGE_ERROR], example: ["The 'page' parameter must be >= 1."] })
    @ApiOkResponse({ type: FleetVehiclesDto, description: 'One page of vehicles and its pagination' })
    @ApiUnauthorized({ code: 'INVALID_TOKEN', message: 'Invalid or expired token.' })
    @ApiForbidden({ code: 'INSUFFICIENT_PERMISSIONS', message: 'You do not have permission to perform this action.' })
    async vehicles(@Query() params: ExposureFiltersParamsDto): Promise<FleetVehiclesDto> {
        return await this.failures.vehicles(params);
    }

    @Get('reports/fleet-failures/vehicles/:id/events')
    @Roles(RoleEnum.COORDINATOR, RoleEnum.SUPERVISOR)
    @ApiOperation({
        summary: 'Everything registered for one vehicle',
        description: 'Failures of the vehicle by the day they happened, the newest first, including the ones the rate leaves out; `countsAsFailure` tells them apart. Each one carries its maintenance and its status.',
    })
    @ApiIdParam('Vehicle')
    @ApiBadRequests({ validation: true, id: true, errors: [RANGE_ERROR], example: ["The 'limit' parameter must be <= 100."] })
    @ApiOkResponse({ type: FleetFailureEventsDto, description: 'One page of failures and its pagination' })
    @ApiUnauthorized({ code: 'INVALID_TOKEN', message: 'Invalid or expired token.' })
    @ApiForbidden({ code: 'INSUFFICIENT_PERMISSIONS', message: 'You do not have permission to perform this action.' })
    async events(@Param('id', ParseIdPipe) vehicleId: number, @Query() params: ExposurePageParamsDto): Promise<FleetFailureEventsDto> {
        return await this.failures.events(vehicleId, params);
    }

    @Post('vehicle-failures/:id/void')
    @HttpCode(HttpStatus.OK)
    @Roles(RoleEnum.COORDINATOR, RoleEnum.SUPERVISOR)
    @AuditAction('vehicle_failure.voided', { bodyFields: ['reason'] })
    @ApiOperation({
        summary: 'Void a wrong or repeated vehicle failure',
        description: 'The failure is kept with who voided it and why, and leaves the indicator. It can only be done once. Its maintenance and incident are free again for the correct record.',
    })
    @ApiIdParam('Vehicle failure')
    @ApiBadRequests({ validation: true, id: true, example: ['reason is required.'] })
    @ApiOkResponse({ type: VehicleFailureVoidedDto, description: 'The id of the voided failure' })
    @ApiNotFound({ code: 'VEHICLE_FAILURE_NOT_FOUND', message: 'Vehicle failure not found.' })
    @ApiConflict({ code: 'VEHICLE_FAILURE_ALREADY_VOIDED', message: 'This vehicle failure was already voided.' })
    @ApiUnauthorized({ code: 'INVALID_TOKEN', message: 'Invalid or expired token.' })
    @ApiForbidden({ code: 'INSUFFICIENT_PERMISSIONS', message: 'You do not have permission to perform this action.' })
    async void(@Param('id', ParseIdPipe) failureId: number, @Body() dto: VoidVehicleFailureDto, @CurrentUser('id') userId: number): Promise<VehicleFailureVoidedDto> {
        return await this.failures.void(failureId, userId, dto.reason);
    }
}
