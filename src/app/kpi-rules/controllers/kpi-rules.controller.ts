import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../../shared/decorators/index.js';
import { RoleEnum } from '../../../shared/enums/index.js';
import { ApiBadRequests, ApiConflict, ApiForbidden, ApiNotFound, ApiUnauthorized } from '../../../shared/utils/swagger/index.js';
import { Roles } from '../../auth/decorators/index.js';
import type { AuthUser } from '../../auth/strategies/jwt.strategy.js';
import { AuditAction } from '../../../modules/audit/admin-audit-events/decorators/audit-action.decorator.js';
import { CreateKpiRuleVersionDto, RetireKpiRuleDto } from '../dto/kpi-rule-write.dto.js';
import { KpiRuleHistoryParamsDto, KpiRuleEvaluateParamsDto, KpiRuleScopeParamsDto } from '../dto/kpi-rules-params.dto.js';
import { KpiEvaluationDto, KpiRuleDto, KpiRuleHistoryDto, KpiRuleRetiredDto, KpiRulesListDto } from '../dto/kpi-rules-response.dto.js';
import { KpiRuleEditingService } from '../services/kpi-rule-editing.service.js';
import { KpiRulesService } from '../services/kpi-rules.service.js';

/**
 * ST-388.2 (ES-388) — rules of the seven indicators and their semantic status: reads, new versions and retirement.
 *
 * Error dictionary: VALIDATION_FAILED 400 | INVALID_KPI_RULE_LIMITS 400 | INVALID_KPI_RULE_ALERT 400 | INVALID_KPI_RULE_SCOPE 400 |
 * INVALID_KPI_RULE_DATE 400 | KPI_NOT_FOUND 404 | DELIVERY_ZONE_NOT_FOUND 404 | KPI_RULE_NOT_FOUND 404 | KPI_RULE_OVERLAP 409 |
 * INVALID_TOKEN 401 | INSUFFICIENT_PERMISSIONS 403 | KPI_RULE_EDIT_NOT_ALLOWED 403.
 */
@ApiTags('KPI rules')
@ApiBearerAuth('access-token')
@Controller('kpi-rules')
export class KpiRulesController {
    constructor(
        private readonly kpiRules: KpiRulesService,
        private readonly editing: KpiRuleEditingService,
    ) {}

    @Get()
    @Roles(RoleEnum.ADMIN, RoleEnum.COORDINATOR, RoleEnum.SUPERVISOR)
    @ApiOperation({
        summary: 'List the seven indicators with the rule in force',
        description:
            "Returns each indicator with its fixed direction and unit and the rule in force on `date` (today in America/La_Paz by default) for `zoneId`: the exception of the zone when it has one in force, else the global rule. `rule: null` means there is no rule and the indicator is only informative: targets are set after a baseline, none is made up. Requires admin, coordinator or supervisor role, or root.",
    })
    @ApiOkResponse({ type: KpiRulesListDto })
    @ApiBadRequests({ validation: true, example: ["The 'date' parameter must be a valid date in YYYY-MM-DD format."] })
    @ApiUnauthorized({ code: 'INVALID_TOKEN', message: 'Invalid or expired token.' })
    @ApiForbidden({ code: 'INSUFFICIENT_PERMISSIONS', message: 'You do not have permission to perform this action.' })
    async list(@Query() params: KpiRuleScopeParamsDto): Promise<KpiRulesListDto> {
        return await this.kpiRules.list(params.zoneId ?? null, params.date);
    }

    @Get(':code/history')
    @Roles(RoleEnum.ADMIN, RoleEnum.COORDINATOR, RoleEnum.SUPERVISOR)
    @ApiOperation({
        summary: 'History of the rules of an indicator',
        description:
            "Returns every version of the rule of the indicator, newest first: who set it, when, why, the days it was in force and the rule it replaced. Versions are never rewritten or deleted, so a past date keeps the rule that applied then. `zoneId` narrows it to the exception of one zone. Requires admin, coordinator or supervisor role, or root.",
    })
    @ApiParam({ name: 'code', type: String, description: 'Code of the indicator, e.g. delivery_promise_compliance' })
    @ApiOkResponse({ type: KpiRuleHistoryDto })
    @ApiBadRequests({ validation: true, example: ["The 'zoneId' parameter must be an integer."] })
    @ApiNotFound({ code: 'KPI_NOT_FOUND', message: 'KPI not found.' })
    @ApiUnauthorized({ code: 'INVALID_TOKEN', message: 'Invalid or expired token.' })
    @ApiForbidden({ code: 'INSUFFICIENT_PERMISSIONS', message: 'You do not have permission to perform this action.' })
    async history(@Param('code') code: string, @Query() params: KpiRuleHistoryParamsDto): Promise<KpiRuleHistoryDto> {
        return await this.kpiRules.history(code, params.zoneId ?? null);
    }

    @Get(':code/evaluate')
    @Roles(RoleEnum.ADMIN, RoleEnum.COORDINATOR, RoleEnum.SUPERVISOR)
    @ApiOperation({
        summary: 'Semantic status of a value against the rule in force',
        description:
            "Judges `value` and `sample` against the rule of the indicator in force on `date` (the last day of the period for a past one, so a later rule never repaints it). Returns the status with its text (En meta, Alerta, Crítico, Sin datos, Informativo), the reason when it is not a verdict and the version of the rule, which is the same version the web and the exports show. Higher-is-better indicators are on target from the target up and critical below the critical limit; lower-is-better the other way round. A sample below the minimum, a value that cannot be told (`unavailableReason`) or nothing to measure is «Sin datos»; no rule in force is «Informativo». Requires admin, coordinator or supervisor role, or root.",
    })
    @ApiParam({ name: 'code', type: String, description: 'Code of the indicator, e.g. delivery_promise_compliance' })
    @ApiOkResponse({ type: KpiEvaluationDto })
    @ApiBadRequests({ validation: true, example: ["The 'sample' parameter must be >= 0.", "The 'value' parameter must be a number."] })
    @ApiNotFound({ code: 'KPI_NOT_FOUND', message: 'KPI not found.' })
    @ApiUnauthorized({ code: 'INVALID_TOKEN', message: 'Invalid or expired token.' })
    @ApiForbidden({ code: 'INSUFFICIENT_PERMISSIONS', message: 'You do not have permission to perform this action.' })
    async evaluate(@Param('code') code: string, @Query() params: KpiRuleEvaluateParamsDto): Promise<KpiEvaluationDto> {
        return await this.kpiRules.evaluate(code, params);
    }

    @Post(':code/versions')
    @AuditAction('kpi_rule.changed', {
        entityIdParam: 'code',
        bodyFields: ['deliveryZoneId', 'targetValue', 'criticalValue', 'minSample', 'evaluationWindowDays', 'alertCountThreshold', 'alertWindowDays', 'validFrom', 'changeReason'],
        metadata: { operation: 'version' },
    })
    @Roles(RoleEnum.ADMIN, RoleEnum.COORDINATOR, RoleEnum.SUPERVISOR)
    @ApiOperation({
        summary: 'Set a new version of the rule of an indicator',
        description:
            "Creates a new version of the global rule or of the exception of one zone: target, critical limit, minimum sample, evaluation window and optional extra alert, with its reason and the day it starts. It closes the open version of the same indicator and scope on that day, so the past keeps the rule that applied then: a rule never starts or ends in the past and is never rewritten. The formula, direction, unit and population of the indicator are fixed and not accepted. The critical limit must be on the worse side of the target (or equal to it), and a percentage cannot exceed 100. An exception needs `exceptionJustification`. The administrator and root edit any indicator; a coordinator or supervisor only the ones they have a permission in force for (403 `KPI_RULE_EDIT_NOT_ALLOWED` otherwise). Requires admin, coordinator or supervisor role, or root.",
    })
    @ApiParam({ name: 'code', type: String, description: 'Code of the indicator, e.g. delivery_promise_compliance' })
    @ApiCreatedResponse({ type: KpiRuleDto })
    @ApiBadRequests({
        validation: true,
        errors: [
            { code: 'INVALID_KPI_RULE_LIMITS', message: 'For an indicator that improves upward, the critical limit must not be above the target.' },
            { code: 'INVALID_KPI_RULE_LIMITS', message: 'A percentage target and critical limit cannot exceed 100.' },
            { code: 'INVALID_KPI_RULE_ALERT', message: 'The extra alert needs both the number of events and the days of its window, or neither.' },
            { code: 'INVALID_KPI_RULE_SCOPE', message: 'An exception for a zone needs a justification.' },
            { code: 'INVALID_KPI_RULE_DATE', message: 'A rule cannot start in the past.' },
            { code: 'INVALID_KPI_RULE_DATE', message: 'A new version cannot start before the open one.' },
        ],
        example: ['targetValue must be a number with at most two decimals.', 'changeReason must not be empty.'],
    })
    @ApiNotFound({ code: 'KPI_NOT_FOUND', message: 'KPI not found.' }, { code: 'DELIVERY_ZONE_NOT_FOUND', message: 'Delivery zone not found.' })
    @ApiConflict({ code: 'KPI_RULE_OVERLAP', message: 'The rule overlaps the validity of another version of the same indicator and scope.' })
    @ApiUnauthorized({ code: 'INVALID_TOKEN', message: 'Invalid or expired token.' })
    @ApiForbidden({ code: 'INSUFFICIENT_PERMISSIONS', message: 'You do not have permission to perform this action.' }, { code: 'KPI_RULE_EDIT_NOT_ALLOWED', message: 'You are not allowed to edit the rules of this indicator.' })
    async createVersion(@Param('code') code: string, @Body() dto: CreateKpiRuleVersionDto, @CurrentUser() user: AuthUser): Promise<KpiRuleDto> {
        return await this.editing.createVersion(code, dto, user);
    }

    @Post(':code/retire')
    @HttpCode(200)
    @AuditAction('kpi_rule.changed', {
        entityIdParam: 'code',
        bodyFields: ['deliveryZoneId', 'validTo', 'reason'],
        metadata: { operation: 'retire' },
    })
    @Roles(RoleEnum.ADMIN, RoleEnum.COORDINATOR, RoleEnum.SUPERVISOR)
    @ApiOperation({
        summary: 'Retire the open rule of an indicator',
        description:
            "Closes the open version of the global rule or of the exception of one zone without replacing it, from `validTo` on (today or later, not before the rule starts). From then on the indicator is only informative in that scope, unless a new version is set; what it showed before keeps its colour. Same permissions as a new version. Requires admin, coordinator or supervisor role, or root.",
    })
    @ApiParam({ name: 'code', type: String, description: 'Code of the indicator, e.g. delivery_promise_compliance' })
    @ApiOkResponse({ type: KpiRuleRetiredDto })
    @ApiBadRequests({ validation: true, errors: [{ code: 'INVALID_KPI_RULE_DATE', message: 'A rule cannot be closed in the past.' }, { code: 'INVALID_KPI_RULE_DATE', message: 'The rule cannot end before it starts.' }], example: ['reason must not be empty.'] })
    @ApiNotFound({ code: 'KPI_NOT_FOUND', message: 'KPI not found.' }, { code: 'KPI_RULE_NOT_FOUND', message: 'The indicator has no open rule in that scope.' })
    @ApiUnauthorized({ code: 'INVALID_TOKEN', message: 'Invalid or expired token.' })
    @ApiForbidden({ code: 'INSUFFICIENT_PERMISSIONS', message: 'You do not have permission to perform this action.' }, { code: 'KPI_RULE_EDIT_NOT_ALLOWED', message: 'You are not allowed to edit the rules of this indicator.' })
    async retire(@Param('code') code: string, @Body() dto: RetireKpiRuleDto, @CurrentUser() user: AuthUser): Promise<KpiRuleRetiredDto> {
        return await this.editing.retire(code, dto, user);
    }
}
