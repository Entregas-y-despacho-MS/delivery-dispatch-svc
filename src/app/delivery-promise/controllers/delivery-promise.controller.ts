import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RoleEnum } from '../../../shared/enums/index.js';
import { ApiBadRequests, ApiForbidden, ApiUnauthorized } from '../../../shared/utils/swagger/index.js';
import { CoordinatorOnly, Roles } from '../../auth/decorators/index.js';
import { DeliveryBacklogDto } from '../dto/delivery-backlog.dto.js';
import {
    DeliveryBacklogParamsDto,
    OtdBreakdownParamsDto,
    OtdCasesParamsDto,
    OtdReportParamsDto,
    OtdTrendParamsDto,
} from '../dto/delivery-promise-params.dto.js';
import { OtdCasesDto } from '../dto/otd-cases.dto.js';
import { OtdReportDto } from '../dto/otd-report.dto.js';
import { OtdBreakdownReportDto, OtdTrendDto } from '../dto/otd-series.dto.js';
import { DeliveryBacklogService } from '../services/delivery-backlog.service.js';
import { OtdCasesService } from '../services/otd-cases.service.js';
import { OtdReportService } from '../services/otd-report.service.js';
import { OtdSeriesService } from '../services/otd-series.service.js';

const RANGE_ERRORS = [
    { code: 'INVALID_DATE_RANGE', message: "The 'from' date must not be after the 'to' date." },
    { code: 'DATE_RANGE_TOO_LARGE', message: 'The date range must not exceed 366 days.' },
];

/** Who reads the OTD (ST-383.2): the coordinator and the supervisor; root passes every guard. */
const OTD_ROLES = [RoleEnum.COORDINATOR, RoleEnum.SUPERVISOR] as const;

/**
 * ST-301.1 (ES-301, Dashboard 1) and ST-383.2 (ES-383, Servicio): the OTD by cohort of expired promise, its trend, its
 * breakdown and the cases behind it, plus the volume of the backlog by dispatch. The promise that is measured comes from
 * the history of ST-383.1 (`dispatch_measured_promises`). The punctuality of ES-54 (`GET /reports/sla`) is not changed:
 * `basis=deliveredAt` answers that other rate from here, labelled as such.
 *
 * The OTD endpoints (`/reports/otd`, `trend`, `breakdown`, `cases`) are for the coordinator and the supervisor; the backlog stays coordinator-only.
 *
 * Error dictionary: VALIDATION_FAILED 400 (missing or invalid `from`, `to`, `zoneId`, `serviceLevelId`, `status`, `basis`, `granularity`, `by`, `outcome`, `page`, `limit` or `overdueLimit`) |
 * INVALID_DATE_RANGE 400 (`from` after `to`) | DATE_RANGE_TOO_LARGE 400 (more than 366 days) | INVALID_TOKEN 401 | INSUFFICIENT_PERMISSIONS 403.
 */
@ApiTags('Delivery promise')
@ApiBearerAuth('access-token')
@Controller('reports/otd')
export class DeliveryPromiseController {
    constructor(
        private readonly otd: OtdReportService,
        private readonly backlog: DeliveryBacklogService,
        private readonly series: OtdSeriesService,
        private readonly cases: OtdCasesService,
    ) {}

    @Get()
    @Roles(...OTD_ROLES)
    @ApiOperation({
        summary: 'On-time delivery (OTD) by cohort of expired promise, or the historic punctuality of completed deliveries',
        description:
            "With `basis=promise` (default) the universe is the delivery dispatches whose MEASURED promise expired between `from` and `to` (YYYY-MM-DD, both inclusive, Bolivia days) and before the moment of the query. The measured promise comes from the history of what the customer was promised (`dispatch_measured_promises`), not from the window the dispatch holds today: a change made up to the end of the promise in force replaces it, whoever asked for it; a change made after it expired does not, so rescheduling a late delivery never hides the miss (`promise.replacedAfterExpiryCount`). The numerator is the deliveries delivered inside their promised window (both ends included). The denominator is the whole cohort, split in classes that never overlap (`promise.breakdown`): `onTime`, `late` (delivered outside the window), `openOverdue` (not finished: it stays in the denominator and counts as a miss) and `closedUndelivered` (failed, returned, or cancelled after the promise expired). A cancellation on or before the end of the measured promise leaves the delivery out (`metrics.excludedCancellations`, with its reason); a later one does not. The rate is N/D (`percentage` null, with the cause in `nd.reason`, never 0) when no delivery is left to measure (`no_valid_cohort`) or when notified deliveries of the range have no promise history (`history_coverage_incomplete`, counted in `promise.unmeasurableCount`): the counts are still shown. `ruleVersion` says which rule produced the figure and `asOf` the moment it was computed. With `basis=deliveredAt` the answer is the historic punctuality of the completed deliveries by closing time (the ES-54 indicator, which `GET /reports/sla` keeps serving unchanged): the denominator is the delivered dispatches closed inside the range, a delivery with no valid window is counted apart in `invalidWindowCount`, cancellations are only counted, `promise` is null and `ruleVersion` is its own. `firstAttempt` is the delivery at the first attempt, rebuilt from the status events (an attempt is a trip that ends in a result; a `not_delivered` and the incident that caused it count once): delivered at the first attempt (on time, late, or with no valid window to tell; shown apart) over the dispatches whose first attempt already happened and could be rebuilt. Dispatches still waiting for their first chance and those whose history cannot be rebuilt are counted apart, out of the rate. It only covers the instrumented period: if `from` is earlier than `firstAttempt.coverage.from` (or there is none yet), `available` is false and `percentage` is null (N/D), with the counts still shown. It places dispatches by the end of their promise window (else closing, else creation), the same for both `basis` values. Optional filters: zone, service level and current status. Not cached. Requires coordinator or supervisor role, or root.",
    })
    @ApiOkResponse({ type: OtdReportDto })
    @ApiBadRequests({
        validation: true,
        errors: RANGE_ERRORS,
        example: ["The 'from' parameter must be a valid date in YYYY-MM-DD format.", "The 'basis' parameter must be one of: promise, deliveredAt."],
    })
    @ApiUnauthorized({ code: 'INVALID_TOKEN', message: 'Invalid or expired token.' })
    @ApiForbidden({ code: 'INSUFFICIENT_PERMISSIONS', message: 'You do not have permission to perform this action.' })
    async getOtd(@Query() params: OtdReportParamsDto): Promise<OtdReportDto> {
        return await this.otd.getOtd(params, params.basis);
    }

    @Get('trend')
    @Roles(...OTD_ROLES)
    @ApiOperation({
        summary: 'OTD trend by period of the expired promise',
        description:
            "The OTD by cohort of measured promise (the same cohort, classes, rule version and N/D causes as `GET /reports/otd`) per day or per week (`granularity`, `day` by default; a week is named by its Monday). A delivery is placed in the period its measured promise expired in, in Bolivia days. Every period of the range up to today is listed, also the ones with nothing to measure, which come as N/D points (`no_valid_cohort`) instead of gaps; a period after today is not, because its promises have not expired. `total` is the whole range as one group and equals the figure of `GET /reports/otd`: the points add up to it. If notified deliveries of the range have no promise history (`unmeasurableCount` above 0) every point is N/D (`history_coverage_incomplete`), with the counts still shown. Optional filters: zone, service level and current status. Not cached. Requires coordinator or supervisor role, or root.",
    })
    @ApiOkResponse({ type: OtdTrendDto })
    @ApiBadRequests({
        validation: true,
        errors: RANGE_ERRORS,
        example: ["The 'from' parameter must be a valid date in YYYY-MM-DD format.", "The 'granularity' parameter must be one of: day, week."],
    })
    @ApiUnauthorized({ code: 'INVALID_TOKEN', message: 'Invalid or expired token.' })
    @ApiForbidden({ code: 'INSUFFICIENT_PERMISSIONS', message: 'You do not have permission to perform this action.' })
    async getTrend(@Query() params: OtdTrendParamsDto): Promise<OtdTrendDto> {
        return await this.series.getTrend(params, params.granularity);
    }

    @Get('breakdown')
    @Roles(...OTD_ROLES)
    @ApiOperation({
        summary: 'OTD broken down by date, zone, shift or service level',
        description:
            "The OTD by cohort of measured promise split by `by`: the day the promise expired (`date`), delivery zone (`zone`), shift of the promise (`shift`: `morning` when it starts before 12:00 Bolivia time, else `afternoon`) or service level (`serviceLevel`). It is the same cohort, classes, rule version and N/D causes as `GET /reports/otd`, and the rows add up to `total`, which equals that figure. Each row carries its counts per class, denominator (its sample size), percentage and, when the rate is N/D, its cause. The deliveries with no zone or no service level are a row with a null `key` and `label`. If notified deliveries of the range have no promise history (`unmeasurableCount` above 0) every row is N/D (`history_coverage_incomplete`), with the counts still shown. Optional filters: zone, service level and current status. Not cached. Requires coordinator or supervisor role, or root.",
    })
    @ApiOkResponse({ type: OtdBreakdownReportDto })
    @ApiBadRequests({
        validation: true,
        errors: RANGE_ERRORS,
        example: ["The 'from' parameter must be a valid date in YYYY-MM-DD format.", "The 'by' parameter must be one of: date, zone, shift, serviceLevel."],
    })
    @ApiUnauthorized({ code: 'INVALID_TOKEN', message: 'Invalid or expired token.' })
    @ApiForbidden({ code: 'INSUFFICIENT_PERMISSIONS', message: 'You do not have permission to perform this action.' })
    async getBreakdown(@Query() params: OtdBreakdownParamsDto): Promise<OtdBreakdownReportDto> {
        return await this.series.getBreakdown(params, params.by);
    }

    @Get('cases')
    @Roles(...OTD_ROLES)
    @ApiOperation({
        summary: 'Cases behind the OTD, paginated',
        description:
            "The deliveries the OTD by cohort of measured promise counts, one page at a time, the oldest expired promise first. Each case has its outcome (`on_time`, `late`, `open_overdue`, `closed_undelivered`), the promise that was measured (window, which operation made it, who asked for the change, how many promises the customer was given, whether a later change came after it expired, whether the history was rebuilt), shift, zone, service level, current status, closing time, the minutes past the promise for an open overdue or late case, and its cancellation when there is one. `outcome` narrows the list; without it the cohort is listed (the cancellations left out of the rate are not), and `excluded_by_cancellation` lists those apart so they can be documented. The total of an outcome is the figure of `GET /reports/otd`. Every case can be linked by `dispatchId`: `GET /dispatches/{dispatchId}/detail` opens its 360° view for the same roles. Optional filters: zone, service level and current status. Not cached. Requires coordinator or supervisor role, or root.",
    })
    @ApiOkResponse({ type: OtdCasesDto })
    @ApiBadRequests({
        validation: true,
        errors: RANGE_ERRORS,
        example: ["The 'from' parameter must be a valid date in YYYY-MM-DD format.", "The 'limit' parameter must be <= 100."],
    })
    @ApiUnauthorized({ code: 'INVALID_TOKEN', message: 'Invalid or expired token.' })
    @ApiForbidden({ code: 'INSUFFICIENT_PERMISSIONS', message: 'You do not have permission to perform this action.' })
    async getCases(@Query() params: OtdCasesParamsDto): Promise<OtdCasesDto> {
        return await this.cases.getCases(params, params.outcome, params.page, params.limit);
    }

    @Get('backlog')
    @CoordinatorOnly()
    @ApiOperation({
        summary: 'Operational summary: volume of the backlog by dispatch and list of open overdue dispatches',
        description:
            "Counts the delivery dispatches whose promise date falls between `from` and `to` (YYYY-MM-DD, both inclusive, Bolivia days; the end of the committed window, or the closing/creation time for a dispatch without a window; a cancelled dispatch is placed by its current window, while `/reports/otd` places it by the promise it had when it was cancelled, so the totals of one period of both endpoints can differ) in mutually exclusive buckets, each dispatch once by its own `dispatchId` and status (never by the status of its batch: one delivered inside a batch still in execution already counts as delivered): `delivered`, `openOverdue` (active with its promise expired), `pending` (active, promise not expired or without a valid window), `notDelivered`, `rescheduled`, `cancelled` and `returned` (`returned` and `returned_to_warehouse`). `pendingByStage` splits the pending ones by exclusive stage (the current status) and by how long they have been in it; `openOverdueByAge` does the same for the overdue ones. `backlogTotal` is `openOverdue` + `pending`: terminal buckets are never added to it. `openOverdue` lists the most overdue dispatches first, with the minutes overdue, the next action, the valid delivery attempts already used (`attemptsUsed`, null if they cannot be rebuilt) and how the first attempt went (`firstAttemptResult`), up to `overdueLimit`. Optional filters: zone, service level and current status. `empty` is true when nothing matches (\"Sin datos\"). Not cached. Requires coordinator role, or root.",
    })
    @ApiOkResponse({ type: DeliveryBacklogDto })
    @ApiBadRequests({
        validation: true,
        errors: RANGE_ERRORS,
        example: ["The 'from' parameter must be a valid date in YYYY-MM-DD format.", "The 'overdueLimit' parameter must be <= 100."],
    })
    @ApiUnauthorized({ code: 'INVALID_TOKEN', message: 'Invalid or expired token.' })
    @ApiForbidden({ code: 'INSUFFICIENT_PERMISSIONS', message: 'You do not have permission to perform this action.' })
    async getBacklog(@Query() params: DeliveryBacklogParamsDto): Promise<DeliveryBacklogDto> {
        return await this.backlog.getBacklog(params, params.overdueLimit);
    }
}
