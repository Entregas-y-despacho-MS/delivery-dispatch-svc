import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RoleEnum } from '../../../shared/enums/index.js';
import { ApiBadRequests, ApiForbidden, ApiUnauthorized } from '../../../shared/utils/swagger/index.js';
import { Roles } from '../../auth/decorators/index.js';
import { CoverageCasesParamsDto, CoverageFiltersParamsDto } from '../dto/route-cutoff-coverage-params.dto.js';
import { FindAllCoverageCasesResponseDto, RouteCutoffCoverageReportDto } from '../dto/route-cutoff-coverage-response.dto.js';
import { RouteCutoffCoverageService } from '../services/route-cutoff-coverage.service.js';

const INVALID_TOKEN = { code: 'INVALID_TOKEN', message: 'Invalid or expired token.' };
const FORBIDDEN = { code: 'INSUFFICIENT_PERMISSIONS', message: 'You do not have permission to perform this action.' };
const BAD_RANGE = { code: 'INVALID_REPORT_DATE_RANGE', message: "The 'from' date must not be after the 'to' date, and the range must not exceed 366 days." };

/**
 * Error dictionary:
 *   VALIDATION_FAILED         400 — Invalid query parameters.
 *   INVALID_REPORT_DATE_RANGE 400 — `from` after `to`, or more than 366 days.
 *   INVALID_TOKEN             401 — No token, or an invalid or expired one.
 *   INSUFFICIENT_PERMISSIONS  403 — Only the coordinator and the supervisor (root bypasses).
 */
@ApiTags('Route cutoff coverage')
@ApiBearerAuth('access-token')
@Controller('reports/route-cutoff-coverage')
export class RouteCutoffCoverageController {
    constructor(private readonly service: RouteCutoffCoverageService) {}

    @Get()
    @Roles(RoleEnum.COORDINATOR, RoleEnum.SUPERVISOR)
    @ApiOperation({
        summary: 'Share of eligible dispatches with a confirmed route at the confirmation deadline',
        description:
            'Reads the cutoffs frozen at the confirmation deadline (`final_review_end_time`) of the operating day before each route day. `covered / eligible`, where `eligible` are the dispatches of the day, with or without a batch, whose promise was approved (or that need none, like a pickup), and `covered` those on a route approved by that instant. Dispatches with no approved promise, or whose customer could still answer, are `excluded`. Later changes never alter a past cutoff. A day without its cutoff is N/D (`no_snapshot`) and is not rebuilt. The totals add the numerators and denominators of the days that have one. Filters: route days (`from`, `to`), delivery zone and shift, as the dispatch had them at the cutoff. The dispatches are listed in `/cases`. These are not the readings of the planning runs (`/planning/cutoffs`). Read-only. Coordinator or supervisor (root too).',
    })
    @ApiOkResponse({ type: RouteCutoffCoverageReportDto })
    @ApiBadRequests({ validation: true, example: ["The 'from' parameter must be a valid date in YYYY-MM-DD format."], errors: [BAD_RANGE] })
    @ApiUnauthorized(INVALID_TOKEN)
    @ApiForbidden(FORBIDDEN)
    async report(@Query() params: CoverageFiltersParamsDto): Promise<RouteCutoffCoverageReportDto> {
        return await this.service.report(params);
    }

    @Get('cases')
    @Roles(RoleEnum.COORDINATOR, RoleEnum.SUPERVISOR)
    @ApiOperation({
        summary: 'Dispatches of the cutoffs: the queue without a route, the covered and the excluded',
        description:
            'The dispatches behind the totals, paginated, with the same filters. `status` is `unrouted` (default), `covered` or `excluded`; the three add up to the counts of the report whatever the page. Ordered by the start of the delivery window (none last), then by block: `without_batch`, `route_validation_failed`, `route_provisional`, `route_pending_review`, `not_in_confirmed_route`, unknown. Everything is as it was at the cutoff. Read-only. Coordinator or supervisor (root too).',
    })
    @ApiOkResponse({ type: FindAllCoverageCasesResponseDto })
    @ApiBadRequests({ validation: true, example: ["The 'status' parameter must be one of: unrouted, covered, excluded."], errors: [BAD_RANGE] })
    @ApiUnauthorized(INVALID_TOKEN)
    @ApiForbidden(FORBIDDEN)
    async cases(@Query() params: CoverageCasesParamsDto): Promise<FindAllCoverageCasesResponseDto> {
        return await this.service.cases(params);
    }
}
