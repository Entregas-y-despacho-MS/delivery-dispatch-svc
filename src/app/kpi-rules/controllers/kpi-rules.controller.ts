import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { RoleEnum } from '../../../shared/enums/index.js';
import { ApiBadRequests, ApiForbidden, ApiNotFound, ApiUnauthorized } from '../../../shared/utils/swagger/index.js';
import { Roles } from '../../auth/decorators/index.js';
import { KpiRuleHistoryParamsDto, KpiRuleEvaluateParamsDto, KpiRuleScopeParamsDto } from '../dto/kpi-rules-params.dto.js';
import { KpiEvaluationDto, KpiRuleHistoryDto, KpiRulesListDto } from '../dto/kpi-rules-response.dto.js';
import { KpiRulesService } from '../services/kpi-rules.service.js';

/**
 * ST-388.2 (ES-388) — rules of the seven indicators and their semantic status, read side.
 *
 * Error dictionary: VALIDATION_FAILED 400 (invalid `zoneId`, `date`, `value`, `sample` or `unavailableReason`) | KPI_NOT_FOUND 404 |
 * INVALID_TOKEN 401 | INSUFFICIENT_PERMISSIONS 403.
 */
@ApiTags('KPI rules')
@ApiBearerAuth('access-token')
@Controller('kpi-rules')
export class KpiRulesController {
    constructor(private readonly kpiRules: KpiRulesService) {}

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
}
