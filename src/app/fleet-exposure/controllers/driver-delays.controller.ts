import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuditAction } from '../../../modules/audit/admin-audit-events/decorators/audit-action.decorator.js';
import { CurrentUser } from '../../../shared/decorators/index.js';
import { RoleEnum } from '../../../shared/enums/index.js';
import { ParseIdPipe } from '../../../shared/pipes/index.js';
import { ApiBadRequests, ApiConflict, ApiForbidden, ApiIdParam, ApiNotFound, ApiUnauthorized } from '../../../shared/utils/swagger/index.js';
import { Roles } from '../../auth/decorators/index.js';
import { ConfirmDelayCauseDto, DelayCasesParamsDto, ExposureFiltersParamsDto } from '../dto/fleet-exposure-params.dto.js';
import { DelayCasesDto, DelayCauseConfirmedDto, DelayCauseHistoryDto, DriverDelayReportDto, DriverDelayRowsDto } from '../dto/fleet-exposure-response.dto.js';
import { DriverDelaysService } from '../services/driver-delays.service.js';

const RANGE_ERROR = { code: 'INVALID_REPORT_DATE_RANGE', message: "The 'from' date must not be after the 'to' date, and the range must not exceed 366 days." };

/**
 * Error dictionary:
 *   INVALID_REPORT_DATE_RANGE  400 — `from` is after `to`, or the range exceeds 366 days.
 *   DISPATCH_NOT_FOUND         404 — No dispatch with the given id.
 *   DELAY_CAUSE_NOT_APPLICABLE 409 — The delivery is not late, or no driver could execute it.
 *   INVALID_TOKEN              401 — JWT is missing, malformed, or expired.
 *   INSUFFICIENT_PERMISSIONS   403 — Only the coordinator and the supervisor (root bypasses): a driver never sees this detail.
 */
@ApiTags('Driver delays')
@ApiBearerAuth('access-token')
@Controller()
export class DriverDelaysController {
    constructor(private readonly delays: DriverDelaysService) {}

    @Get('reports/driver-delays')
    @Roles(RoleEnum.COORDINATOR, RoleEnum.SUPERVISOR)
    @ApiOperation({
        summary: 'Delays confirmed as under the driver’s control',
        description: 'Over the deliveries whose measured promise expired in the range and that a driver could execute (the one who held it when it expired, having accepted the route by then, not held back by the load check, not cancelled in time): the late ones confirmed as `driver_controllable` × 100. Late ones without confirmation are `unattributed` and never count against anyone. Expired deliveries nobody could execute are only counted in `notExecutable`, and the ones marked as delivered with no closing time (they cannot be judged) in `withoutClosingTime`. Without opportunities the value is `null` (`nd`). `evaluation` applies the KPI rule and its minimum sample.',
    })
    @ApiBadRequests({ validation: true, errors: [RANGE_ERROR], example: ["The 'shift' parameter must be one of: morning, afternoon."] })
    @ApiOkResponse({ type: DriverDelayReportDto, description: 'The rate, its counts by cause, the status and the trend' })
    @ApiUnauthorized({ code: 'INVALID_TOKEN', message: 'Invalid or expired token.' })
    @ApiForbidden({ code: 'INSUFFICIENT_PERMISSIONS', message: 'You do not have permission to perform this action.' })
    async report(@Query() params: ExposureFiltersParamsDto): Promise<DriverDelayReportDto> {
        return await this.delays.report(params);
    }

    @Get('reports/driver-delays/drivers')
    @Roles(RoleEnum.COORDINATOR, RoleEnum.SUPERVISOR)
    @ApiOperation({
        summary: 'The same figures for each driver',
        description: 'Ordered by name, never by the rate: it is not a ranking. A driver under the minimum sample of the rule is not judged (`evaluation.status` is `no_data`). Compare drivers only with the same `zoneId` and `shift` filters.',
    })
    @ApiBadRequests({ validation: true, errors: [RANGE_ERROR], example: ["The 'page' parameter must be >= 1."] })
    @ApiOkResponse({ type: DriverDelayRowsDto, description: 'One page of drivers and its pagination' })
    @ApiUnauthorized({ code: 'INVALID_TOKEN', message: 'Invalid or expired token.' })
    @ApiForbidden({ code: 'INSUFFICIENT_PERMISSIONS', message: 'You do not have permission to perform this action.' })
    async drivers(@Query() params: ExposureFiltersParamsDto): Promise<DriverDelayRowsDto> {
        return await this.delays.drivers(params);
    }

    @Get('reports/driver-delays/cases')
    @Roles(RoleEnum.COORDINATOR, RoleEnum.SUPERVISOR)
    @ApiOperation({
        summary: 'The late deliveries behind the figures',
        description: 'Late opportunities, the oldest promise first, with the driver, the route, the promise and the cause in force with who confirmed it. Filter by `driverId` and `cause`.',
    })
    @ApiBadRequests({ validation: true, errors: [RANGE_ERROR], example: ["The 'driverId' parameter must be >= 1."] })
    @ApiOkResponse({ type: DelayCasesDto, description: 'One page of cases and its pagination' })
    @ApiUnauthorized({ code: 'INVALID_TOKEN', message: 'Invalid or expired token.' })
    @ApiForbidden({ code: 'INSUFFICIENT_PERMISSIONS', message: 'You do not have permission to perform this action.' })
    async cases(@Query() params: DelayCasesParamsDto): Promise<DelayCasesDto> {
        return await this.delays.cases(params);
    }

    @Get('dispatches/:id/delay-causes')
    @Roles(RoleEnum.COORDINATOR, RoleEnum.SUPERVISOR)
    @ApiOperation({ summary: 'History of the causes confirmed for a delivery', description: 'Every confirmation, the oldest first. The last one of the measured promise is the one in force.' })
    @ApiIdParam('Dispatch')
    @ApiBadRequests({ id: true })
    @ApiOkResponse({ type: DelayCauseHistoryDto, description: 'The confirmations of the delivery' })
    @ApiNotFound({ code: 'DISPATCH_NOT_FOUND', message: 'Dispatch not found.' })
    @ApiUnauthorized({ code: 'INVALID_TOKEN', message: 'Invalid or expired token.' })
    @ApiForbidden({ code: 'INSUFFICIENT_PERMISSIONS', message: 'You do not have permission to perform this action.' })
    async history(@Param('id', ParseIdPipe) dispatchId: number): Promise<DelayCauseHistoryDto> {
        return await this.delays.history(dispatchId);
    }

    @Post('dispatches/:id/delay-causes')
    @HttpCode(HttpStatus.CREATED)
    @Roles(RoleEnum.COORDINATOR, RoleEnum.SUPERVISOR)
    @AuditAction('delay_cause.confirmed', { bodyFields: ['cause', 'reason'] })
    @ApiOperation({
        summary: 'Confirm the cause of a late delivery',
        description: 'Adds a confirmation with its reason; the previous ones stay. The driver is the one the indicator holds for the delivery. `unattributed` takes a confirmation back. It does not change the dispatch or take any action on the driver.',
    })
    @ApiIdParam('Dispatch')
    @ApiBadRequests({ validation: true, id: true, example: ['reason is required.'] })
    @ApiCreatedResponse({ type: DelayCauseConfirmedDto, description: 'The confirmation as it was stored' })
    @ApiNotFound({ code: 'DISPATCH_NOT_FOUND', message: 'Dispatch not found.' })
    @ApiConflict({ code: 'DELAY_CAUSE_NOT_APPLICABLE', message: 'This delivery is not a late delivery assigned to a driver: there is no delay to attribute.' })
    @ApiUnauthorized({ code: 'INVALID_TOKEN', message: 'Invalid or expired token.' })
    @ApiForbidden({ code: 'INSUFFICIENT_PERMISSIONS', message: 'You do not have permission to perform this action.' })
    async confirm(@Param('id', ParseIdPipe) dispatchId: number, @Body() dto: ConfirmDelayCauseDto, @CurrentUser('id') userId: number): Promise<DelayCauseConfirmedDto> {
        return await this.delays.confirm(dispatchId, userId, dto);
    }
}
