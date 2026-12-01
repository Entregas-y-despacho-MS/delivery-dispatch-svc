import { Injectable } from '@nestjs/common';
import { isUniqueViolation } from '../../../shared/orm/unique-violation.js';
import { RoleEnum } from '../../../shared/enums/index.js';
import type { AuthUser } from '../../auth/strategies/jwt.strategy.js';
import type { FindKpiRuleEditorsParamsDto, GrantKpiRuleEditorDto, RevokeKpiRuleEditorDto } from '../dto/kpi-rule-write.dto.js';
import type { KpiRuleEditorDto, KpiRuleMyPermissionsDto } from '../dto/kpi-rules-response.dto.js';
import {
    InvalidKpiRuleEditorException, KpiNotFoundException, KpiRuleEditorAlreadyExistsException, KpiRuleEditorAlreadyRevokedException, KpiRuleEditorNotFoundException,
} from '../exceptions/index.js';
import { KpiRuleWritesRepository } from '../repositories/kpi-rule-writes.repository.js';
import { KpiRulesRepository } from '../repositories/kpi-rules.repository.js';
import { KpiRuleEditingService } from './kpi-rule-editing.service.js';

/** Roles that can be granted permission to edit rules: the administrator and root already edit everything; the driver never does. */
const GRANTABLE_ROLES: readonly string[] = [RoleEnum.COORDINATOR, RoleEnum.SUPERVISOR];

/**
 * ST-388.2 (ES-388) — who may edit the rules of each indicator. A permission is granted and revoked, never deleted, so the history of
 * who could edit is kept; it is separate from any permission over `settings`, so granting or revoking one never touches ES-67 or ES-310.
 */
@Injectable()
export class KpiRuleEditorsService {
    constructor(
        private readonly reads: KpiRulesRepository,
        private readonly writes: KpiRuleWritesRepository,
    ) {}

    async list(params: FindKpiRuleEditorsParamsDto): Promise<KpiRuleEditorDto[]> {
        return await this.writes.findEditors({ kpiCode: params.kpiCode ?? null, userId: params.userId ?? null, includeRevoked: params.includeRevoked ?? false });
    }

    /** What the screen needs to know to enable or disable the editing: every indicator, or the ones with a permission in force. */
    async myPermissions(actor: AuthUser): Promise<KpiRuleMyPermissionsDto> {
        if (KpiRuleEditingService.canEditAll(actor.role)) return { canEditAll: true, kpiCodes: [] };
        return { canEditAll: false, kpiCodes: await this.writes.findGrantedCodes(actor.id) };
    }

    async grant(dto: GrantKpiRuleEditorDto, actor: AuthUser): Promise<KpiRuleEditorDto> {
        const kpi = await this.reads.findKpiByCode(dto.kpiCode);
        if (kpi === null) throw new KpiNotFoundException();
        const candidate = await this.writes.findEditorCandidate(dto.userId);
        if (candidate === null) throw new InvalidKpiRuleEditorException('The user does not exist.');
        if (!candidate.active) throw new InvalidKpiRuleEditorException('The user is inactive.');
        if (!GRANTABLE_ROLES.includes(candidate.role)) {
            throw new InvalidKpiRuleEditorException('Only a coordinator or supervisor can be granted permission to edit rules: the administrator and root edit every indicator already.');
        }
        try {
            const id = await this.writes.insertEditor(kpi.kpiId, dto.userId, actor.id, dto.reason);
            return (await this.writes.findEditorById(id))!;
        } catch (error) {
            if (isUniqueViolation(error)) throw new KpiRuleEditorAlreadyExistsException();
            throw error;
        }
    }

    async revoke(id: number, dto: RevokeKpiRuleEditorDto, actor: AuthUser): Promise<KpiRuleEditorDto> {
        if (await this.writes.revokeEditor(id, actor.id, dto.reason)) return (await this.writes.findEditorById(id))!;
        // Nothing was changed: it never existed, or somebody revoked it first.
        throw (await this.writes.findEditorById(id)) === null ? new KpiRuleEditorNotFoundException() : new KpiRuleEditorAlreadyRevokedException();
    }
}
