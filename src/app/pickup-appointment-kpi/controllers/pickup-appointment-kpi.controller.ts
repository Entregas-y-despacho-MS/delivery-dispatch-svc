import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RoleEnum } from '../../../shared/enums/role.enum.js';
import { ApiBadRequests, ApiForbidden, ApiUnauthorized } from '../../../shared/utils/swagger/index.js';
import { Roles } from '../../auth/decorators/index.js';
import { PickupAppointmentKpiDto } from '../dto/pickup-appointment-kpi.dto.js';
import { PickupAppointmentKpiParamsDto } from '../dto/pickup-appointment-kpi-params.dto.js';
import { PickupAppointmentKpiService } from '../services/pickup-appointment-kpi.service.js';

/**
 * ST-387.2 (ES-387, KPI 6) — compliance of supplier-pickup appointments inside the accepted window.
 *
 * Error dictionary: VALIDATION_FAILED 400 (missing or invalid `from`, `to`, `supplierId`, `warehouseId`, `zoneId`, `status`, `category`, `page` or `limit`) |
 * INVALID_DATE_RANGE 400 (`from` after `to`) | DATE_RANGE_TOO_LARGE 400 (more than 366 days) | INVALID_TOKEN 401 | INSUFFICIENT_PERMISSIONS 403.
 */
@ApiTags('Pickup appointments')
@ApiBearerAuth('access-token')
@Controller('reports/pickup-appointments')
export class PickupAppointmentKpiController {
    constructor(private readonly service: PickupAppointmentKpiService) {}

    @Get()
    @Roles(RoleEnum.COORDINATOR, RoleEnum.SUPERVISOR)
    @ApiOperation({
        summary: 'Supplier-pickup appointments met inside the accepted window (KPI 6), with the detail behind the rate',
        description:
            "Rate = appointments collected on or before the end of the accepted window / eligible appointments whose deadline expired x 100. The universe is the supplier pickups whose MEASURED appointment (`supplier_pickup_measured_appointments`) ends between `from` and `to` (YYYY-MM-DD, both inclusive, Bolivia days). The measured appointment is the accepted window, not the one the dispatch holds today: a change made on or before the end of the window in force replaces it, a later one does not, so rescheduling a late pickup never hides the miss (`replacedAfterExpiry`). The moment of collection is the carrier's custody; the arrival at the warehouse and the inventory receipt are never used. Each appointment falls in exactly one category (`counts`): `onTime` (the numerator), `late`, `failed`, `pendingOverdue` and `cancelledAfterExpiry` (all breaches, with no grace period), and the ones outside the rate: `notDue` (deadline not reached at `asOf`, even if collected early), `cancelledBeforeExpiry` (cancelled on or before the deadline) and `unknownTiming` (the status says collected but the moment is missing: N/D, never guessed). `value` is null (N/D) with `unavailableReason` when no appointment is eligible; it is never 0 by default. `evaluation` judges the value against the rule in force on the last day of the period (today for a running one) and `ruleVersionId` names it; with a supplier, warehouse, zone or status filter the cohort is a cut, `filtered` is true and `evaluation` is null. The `category` filter, `page` and `limit` only shape the detail list (`data`, `meta`); they never change the rate or the counts. This clock is independent from the RMA receipt (`GET /reports/rma-receipts`). Not cached. Requires coordinator or supervisor role, or root.",
    })
    @ApiOkResponse({ type: PickupAppointmentKpiDto })
    @ApiBadRequests({
        validation: true,
        errors: [
            { code: 'INVALID_DATE_RANGE', message: "The 'from' date must not be after the 'to' date." },
            { code: 'DATE_RANGE_TOO_LARGE', message: 'The date range must not exceed 366 days.' },
        ],
        example: ["The 'from' parameter must be a valid date in YYYY-MM-DD format.", "The 'limit' parameter must be <= 100."],
    })
    @ApiUnauthorized({ code: 'INVALID_TOKEN', message: 'Invalid or expired token.' })
    @ApiForbidden({ code: 'INSUFFICIENT_PERMISSIONS', message: 'You do not have permission to perform this action.' })
    async getReport(@Query() params: PickupAppointmentKpiParamsDto): Promise<PickupAppointmentKpiDto> {
        return await this.service.getReport(params);
    }
}
