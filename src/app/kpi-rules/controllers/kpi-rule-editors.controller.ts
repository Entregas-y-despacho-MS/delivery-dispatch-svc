import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../../shared/decorators/index.js';
import { RoleEnum } from '../../../shared/enums/index.js';
import { ParseIdPipe } from '../../../shared/pipes/index.js';
import { ApiBadRequests, ApiConflict, ApiForbidden, ApiIdParam, ApiNotFound, ApiUnauthorized } from '../../../shared/utils/swagger/index.js';
import { AdminOnly, Roles } from '../../auth/decorators/index.js';
import type { AuthUser } from '../../auth/strategies/jwt.strategy.js';
import { AuditAction } from '../../../modules/audit/admin-audit-events/decorators/audit-action.decorator.js';
import { FindKpiRuleEditorsParamsDto, GrantKpiRuleEditorDto, RevokeKpiRuleEditorDto } from '../dto/kpi-rule-write.dto.js';
import { KpiRuleEditorDto, KpiRuleMyPermissionsDto } from '../dto/kpi-rules-response.dto.js';
import { KpiRuleEditorsService } from '../services/kpi-rule-editors.service.js';

/**
 * ST-388.2 (ES-388) — who may edit the rules of each indicator. Registered before `KpiRulesController` so `editors` and
 * `my-permissions` are never read as an indicator code.
 *
 * Error dictionary: VALIDATION_FAILED 400 | INVALID_KPI_RULE_EDITOR 400 | KPI_NOT_FOUND 404 | KPI_RULE_EDITOR_NOT_FOUND 404 |
 * KPI_RULE_EDITOR_ALREADY_EXISTS 409 | KPI_RULE_EDITOR_ALREADY_REVOKED 409 | INVALID_TOKEN 401 | INSUFFICIENT_PERMISSIONS 403.
 */
@ApiTags('KPI rules')
@ApiBearerAuth('access-token')
@Controller('kpi-rules')
export class KpiRuleEditorsController {
    constructor(private readonly editors: KpiRuleEditorsService) {}

    @Get('my-permissions')
    @Roles(RoleEnum.ADMIN, RoleEnum.COORDINATOR, RoleEnum.SUPERVISOR)
    @ApiOperation({
        summary: 'Which indicators the caller may edit',
        description: 'Returns `canEditAll: true` for the administrator and root, and for a coordinator or supervisor the codes of the indicators they have a permission in force for. The web uses it to enable or disable the editing. Requires admin, coordinator or supervisor role, or root.',
    })
    @ApiOkResponse({ type: KpiRuleMyPermissionsDto })
    @ApiUnauthorized({ code: 'INVALID_TOKEN', message: 'Invalid or expired token.' })
    @ApiForbidden({ code: 'INSUFFICIENT_PERMISSIONS', message: 'You do not have permission to perform this action.' })
    async myPermissions(@CurrentUser() user: AuthUser): Promise<KpiRuleMyPermissionsDto> {
        return await this.editors.myPermissions(user);
    }

    @Get('editors')
    @AdminOnly()
    @ApiOperation({
        summary: 'List who may edit the rules of each indicator',
        description: 'Returns the permissions in force to edit the rules of an indicator (its global rule and its zone exceptions), newest first, or also the revoked ones with `includeRevoked`. The administrator and root edit every indicator and have no row. Requires admin role or root.',
    })
    @ApiOkResponse({ type: [KpiRuleEditorDto] })
    @ApiBadRequests({ validation: true, example: ["The 'userId' parameter must be an integer."] })
    @ApiUnauthorized({ code: 'INVALID_TOKEN', message: 'Invalid or expired token.' })
    @ApiForbidden({ code: 'INSUFFICIENT_PERMISSIONS', message: 'You do not have permission to perform this action.' })
    async list(@Query() params: FindKpiRuleEditorsParamsDto): Promise<KpiRuleEditorDto[]> {
        return await this.editors.list(params);
    }

    @Post('editors')
    @AuditAction('kpi_rule_editor.changed', { entityIdFrom: 'response', bodyFields: ['kpiCode', 'userId', 'reason'], metadata: { operation: 'grant' } })
    @AdminOnly()
    @ApiOperation({
        summary: 'Grant a user permission to edit the rules of an indicator',
        description: 'Lets an active coordinator or supervisor edit the rules of one indicator (global and zone exceptions). It does not change any other permission: the alert thresholds of ES-67 and the settings of ES-310 keep their owners. The grant is recorded with its reason and author. Requires admin role or root.',
    })
    @ApiCreatedResponse({ type: KpiRuleEditorDto })
    @ApiBadRequests({ validation: true, errors: [{ code: 'INVALID_KPI_RULE_EDITOR', message: 'The user is inactive.' }, { code: 'INVALID_KPI_RULE_EDITOR', message: 'The user does not exist.' }, { code: 'INVALID_KPI_RULE_EDITOR', message: 'Only a coordinator or supervisor can be granted permission to edit rules: the administrator and root edit every indicator already.' }], example: ['reason must not be empty.'] })
    @ApiNotFound({ code: 'KPI_NOT_FOUND', message: 'KPI not found.' })
    @ApiConflict({ code: 'KPI_RULE_EDITOR_ALREADY_EXISTS', message: 'The user already has permission to edit the rules of this indicator.' })
    @ApiUnauthorized({ code: 'INVALID_TOKEN', message: 'Invalid or expired token.' })
    @ApiForbidden({ code: 'INSUFFICIENT_PERMISSIONS', message: 'You do not have permission to perform this action.' })
    async grant(@Body() dto: GrantKpiRuleEditorDto, @CurrentUser() user: AuthUser): Promise<KpiRuleEditorDto> {
        return await this.editors.grant(dto, user);
    }

    @Post('editors/:id/revoke')
    @HttpCode(200)
    @AuditAction('kpi_rule_editor.changed', { bodyFields: ['reason'], metadata: { operation: 'revoke' } })
    @AdminOnly()
    @ApiOperation({
        summary: 'Revoke a permission to edit rules',
        description: 'Ends the permission. It is kept in the history with who revoked it and why; it is never deleted. Rules already set stay as they are. Requires admin role or root.',
    })
    @ApiIdParam('Permission')
    @ApiOkResponse({ type: KpiRuleEditorDto })
    @ApiBadRequests({ validation: true, id: true, example: ['reason must not be empty.'] })
    @ApiNotFound({ code: 'KPI_RULE_EDITOR_NOT_FOUND', message: 'Permission to edit rules not found.' })
    @ApiConflict({ code: 'KPI_RULE_EDITOR_ALREADY_REVOKED', message: 'The permission was already revoked.' })
    @ApiUnauthorized({ code: 'INVALID_TOKEN', message: 'Invalid or expired token.' })
    @ApiForbidden({ code: 'INSUFFICIENT_PERMISSIONS', message: 'You do not have permission to perform this action.' })
    async revoke(@Param('id', ParseIdPipe) id: number, @Body() dto: RevokeKpiRuleEditorDto, @CurrentUser() user: AuthUser): Promise<KpiRuleEditorDto> {
        return await this.editors.revoke(id, dto, user);
    }
}
