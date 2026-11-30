import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RoleEnum } from '../../../shared/enums/role.enum.js';
import { ApiBadRequests, ApiForbidden, ApiUnauthorized } from '../../../shared/utils/swagger/index.js';
import { Roles } from '../../auth/decorators/index.js';
import { RmaReceiptKpiDto } from '../dto/rma-receipt-kpi.dto.js';
import { RmaReceiptKpiParamsDto } from '../dto/rma-receipt-kpi-params.dto.js';
import { RmaReceiptKpiService } from '../services/rma-receipt-kpi.service.js';

/**
 * ST-387.2 (ES-387, KPI 7) — median days from Inventory's approval to the physical receipt of an RMA, beside the open, failed and cancelled ones.
 *
 * Error dictionary: VALIDATION_FAILED 400 (missing or invalid `from`, `to`, `warehouseId`, `zoneId`, `status`, `category`, `page` or `limit`) |
 * INVALID_DATE_RANGE 400 (`from` after `to`) | DATE_RANGE_TOO_LARGE 400 (more than 366 days) | INVALID_TOKEN 401 | INSUFFICIENT_PERMISSIONS 403.
 */
@ApiTags('RMA receipt')
@ApiBearerAuth('access-token')
@Controller('reports/rma-receipts')
export class RmaReceiptKpiController {
    constructor(private readonly service: RmaReceiptKpiService) {}

    @Get()
    @Roles(RoleEnum.COORDINATOR, RoleEnum.SUPERVISOR)
    @ApiOperation({
        summary: 'Median days from approval to physical receipt of an RMA (KPI 7), with the open, failed and cancelled ones',
        description:
            "Value = median of the days between Inventory's first approval (`approvedAt`) and the first physical receipt in the warehouse (`receivedAt`) of the RMA that were received (odd count: the middle one; even: the mean of the two middle ones). «Received» means the warehouse receipt, never the driver's arrival; whatever its result (`complete`, `with_differences`, `rejected`) and even an `orphan` receipt, the first report is the one measured: a later correction does not move it. An RMA is placed in `from`..`to` (YYYY-MM-DD, both inclusive, Bolivia days) by its receipt, or by its approval while it has not been received, so open cases do not disappear. Because of that, `open`, `failed` and `cancelled` describe the RMA approved in the period, not the whole backlog at the moment of the query: an RMA approved before `from` and still open does not appear. Each RMA falls in exactly one category: `received` (the only ones in the median), `receivedWithoutApproval` and `inconsistentDates` (received but with no usable clock, left out and counted apart), `open`, `failed` and `cancelled`. The open, failed and cancelled ones are always returned beside the median with their quantity and age in days (`open`, `failed`, `cancelled`), never hidden behind it. `value` is null (N/D) with `unavailableReason` (`empty_cohort`, `no_received_cases`, `missing_approval`), never 0. An RMA without a CRM case (`withoutCrmCorrelationCount`) is reported but still measured. `evaluation` judges the median against the rule in force on the last day of the period (today for a running one) and `ruleVersionId` names it; with a warehouse, zone or status filter the cohort is a cut, `filtered` is true and `evaluation` is null (a warehouse, zone or status filter also leaves out the receipts that match no pickup). The `category` filter, `page` and `limit` only shape the detail list (`data`, `meta`). This clock is independent from the supplier-pickup appointments (`GET /reports/pickup-appointments`). Not cached. Requires coordinator or supervisor role, or root.",
    })
    @ApiOkResponse({ type: RmaReceiptKpiDto })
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
    async getReport(@Query() params: RmaReceiptKpiParamsDto): Promise<RmaReceiptKpiDto> {
        return await this.service.getReport(params);
    }
}
