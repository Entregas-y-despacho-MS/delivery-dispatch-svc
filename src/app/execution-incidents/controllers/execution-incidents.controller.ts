import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RoleEnum } from '../../../shared/enums/index.js';
import { ApiBadRequests, ApiForbidden, ApiUnauthorized } from '../../../shared/utils/swagger/index.js';
import { Roles } from '../../auth/decorators/index.js';
import { assertSlaRange } from '../../sla-report/domain/sla-date-range.js';
import { ExecutionIncidentsParamsDto } from '../dto/execution-incidents-params.dto.js';
import { ExecutionIncidentsReportDto } from '../dto/execution-incidents-response.dto.js';
import { ExecutionIncidentsService } from '../services/execution-incidents.service.js';

/**
 * ST-385.2 (ES-385, Dashboard Calidad) — deliveries executed with an incident and their causal breakdown, read-only.
 *
 * Error dictionary: VALIDATION_FAILED 400 (missing or invalid `from`, `to`, `timeZone`, `zoneId`, `causalClass`, `severity`,
 * `countsAsAttempt`, `order`, `page` or `limit`) | INVALID_DATE_RANGE 400 (`from` after `to`) | DATE_RANGE_TOO_LARGE 400 (more than 366 days) |
 * INVALID_TOKEN 401 | INSUFFICIENT_PERMISSIONS 403.
 */
@ApiTags('Quality KPIs')
@ApiBearerAuth('access-token')
@Controller('reports/execution-incidents')
export class ExecutionIncidentsController {
    constructor(private readonly incidents: ExecutionIncidentsService) {}

    @Get()
    @Roles(RoleEnum.COORDINATOR, RoleEnum.SUPERVISOR)
    @ApiOperation({
        summary: 'Quality: deliveries executed with an incident, rate and causal breakdown',
        description:
            "Returns the share of unique deliveries with at least one valid incident during execution over the unique deliveries whose execution started in the same cohort (× 100), with its numerator, denominator, sample size `n`, formula and date basis. The cohort is placed by the first time each delivery went in transit (`from` and `to`, YYYY-MM-DD, inclusive, Bolivia days, at most 366; `timeZone` only accepts America/La_Paz): an incident after the end of the range still counts when its delivery started inside it. `summary` keeps events and deliveries apart: a delivery with three incidents adds 1 to the rate and 3 to `eventCount`, and a breakdown by cause or severity can list one delivery under several keys, so only `affectedDispatchCount` is the numerator. An incident is not always a failed attempt: `countingAsAttempt` and `notCountingAsAttempt` tell them apart. A cause `vehicle` needs a valid mechanical breakdown linked to the incident, which confirms the cause and adds no event; a cause not confirmed is `other`. When nothing started the figure is N/D (`available: false`, `empty_cohort`, or `execution_start_not_recorded` if deliveries of the period lack their start event, counted in `withoutStartEventCount`); with deliveries and no incident it is a real 0. `evaluation` is the semantic status against the rule in force on the last day of the period, with its `ruleVersionId` (null when a filter narrows the numerator). Filters combine: `zoneId` (the current zone of the delivery), `causalClass`, `severity` and `countsAsAttempt` narrow the incidents; the denominator stays the cohort. `page`/`limit`/`order` paginate the event detail only; the rate always covers the whole filtered cohort. Incidents rebuilt from the history are included and counted in `reconstructedEventCount`. The detail carries no personal data and no evidence URL. Not cached. Requires coordinator or supervisor role, or root.",
    })
    @ApiOkResponse({ type: ExecutionIncidentsReportDto })
    @ApiBadRequests({
        validation: true,
        errors: [
            { code: 'INVALID_DATE_RANGE', message: "The 'from' date must not be after the 'to' date." },
            { code: 'DATE_RANGE_TOO_LARGE', message: 'The date range must not exceed 366 days.' },
        ],
        example: ["The 'from' parameter must be a valid date in YYYY-MM-DD format.", "The 'causalClass' parameter must be one of: customer, dispatch, vehicle, product, other."],
    })
    @ApiUnauthorized({ code: 'INVALID_TOKEN', message: 'Invalid or expired token.' })
    @ApiForbidden({ code: 'INSUFFICIENT_PERMISSIONS', message: 'You do not have permission to perform this action.' })
    async getReport(@Query() params: ExecutionIncidentsParamsDto): Promise<ExecutionIncidentsReportDto> {
        assertSlaRange(params.from, params.to);
        const { page, limit, order, timeZone: _timeZone, ...filters } = params;
        return await this.incidents.getReport(filters, { page, limit, order });
    }
}
