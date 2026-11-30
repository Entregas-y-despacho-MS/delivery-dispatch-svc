import { Injectable } from '@nestjs/common';
import { DeliveryZoneNotFoundException } from '../../../modules/catalog/delivery-zones/exceptions/index.js';
import { todayInOperatingTimeZone } from '../../../modules/dispatch/dispatches/utils/operating-date.util.js';
import { RoleEnum } from '../../../shared/enums/index.js';
import type { AuthUser } from '../../auth/strategies/jwt.strategy.js';
import type { KpiDefinition } from '../domain/kpi-rule.js';
import { alertViolation, limitsViolation, scopeViolation } from '../domain/kpi-rule-validation.js';
import type { CreateKpiRuleVersionDto, RetireKpiRuleDto } from '../dto/kpi-rule-write.dto.js';
import type { KpiRuleDto, KpiRuleRetiredDto } from '../dto/kpi-rules-response.dto.js';
import {
    InvalidKpiRuleAlertException, InvalidKpiRuleDateException, InvalidKpiRuleLimitsException, InvalidKpiRuleScopeException,
    KpiNotFoundException, KpiRuleEditNotAllowedException, KpiRuleNotFoundException,
} from '../exceptions/index.js';
import { KpiRuleWritesRepository } from '../repositories/kpi-rule-writes.repository.js';
import { KpiRulesRepository } from '../repositories/kpi-rules.repository.js';
import { KpiEventCounters } from './kpi-event-counters.service.js';
import { mapKpiRuleWriteError } from '../utils/kpi-rule-db-errors.js';

/** Roles that edit the rules of every indicator without a permission row. Root bypasses the role guard and is included here. */
const EDIT_ALL_ROLES: readonly RoleEnum[] = [RoleEnum.ROOT, RoleEnum.ADMIN];

/**
 * ST-388.2 (ES-388) — creating and retiring rule versions. Who may edit: the administrator and root any indicator; a coordinator or
 * supervisor only the ones with a permission in force in `kpi_rule_editors`, read with the role of the moment. This does not touch the
 * permissions over `settings` (ES-67 alert thresholds, ES-310 password policy), which keep their owners.
 */
@Injectable()
export class KpiRuleEditingService {
    constructor(
        private readonly reads: KpiRulesRepository,
        private readonly writes: KpiRuleWritesRepository,
        private readonly counters: KpiEventCounters,
    ) {}

    static canEditAll(role: RoleEnum): boolean {
        return EDIT_ALL_ROLES.includes(role);
    }

    /** 403 before the meaning of the request is looked at (the indicator, the zone, the limits): a code or a zone that does not exist is not revealed to someone who may not edit. The shape of the body is checked earlier, by the validation pipe. */
    async assertCanEdit(actor: AuthUser, code: string): Promise<void> {
        if (KpiRuleEditingService.canEditAll(actor.role)) return;
        if (await this.writes.hasActiveEditorGrant(actor.id, code)) return;
        throw new KpiRuleEditNotAllowedException();
    }

    async createVersion(code: string, dto: CreateKpiRuleVersionDto, actor: AuthUser): Promise<KpiRuleDto> {
        await this.assertCanEdit(actor, code);
        const kpi = await this.requireKpi(code);
        const zoneId = dto.deliveryZoneId ?? null;

        const scope = scopeViolation(dto);
        if (scope) throw new InvalidKpiRuleScopeException(scope);
        const limits = limitsViolation({ direction: kpi.betterDirection, unit: kpi.unit, targetValue: dto.targetValue, criticalValue: dto.criticalValue });
        if (limits) throw new InvalidKpiRuleLimitsException(limits);
        const alert = alertViolation(dto);
        if (alert) throw new InvalidKpiRuleAlertException(alert);
        // The events of some indicators have no zone (a supplier pickup has none): an extra alert in a zone would never be evaluated.
        if (zoneId !== null && dto.alertCountThreshold != null && this.counters.for(code)?.supportsZone === false) {
            throw new InvalidKpiRuleAlertException('The events of this indicator have no zone: its extra alert can only be set in the global rule.');
        }

        const today = todayInOperatingTimeZone();
        if (dto.validFrom < today) throw new InvalidKpiRuleDateException(`A rule cannot start in the past (validFrom ${dto.validFrom}, today ${today}).`);
        if (zoneId !== null && !(await this.writes.zoneExists(zoneId))) throw new DeliveryZoneNotFoundException();
        const open = await this.writes.findOpenRule(code, zoneId);
        if (open && dto.validFrom < open.validFrom) throw new InvalidKpiRuleDateException(`A new version cannot start before the open one (${open.validFrom}).`);

        try {
            const id = await this.writes.insertVersion({
                kpiId: kpi.kpiId, deliveryZoneId: zoneId, createdBy: actor.id, targetValue: dto.targetValue, criticalValue: dto.criticalValue,
                minSample: dto.minSample, evaluationWindowDays: dto.evaluationWindowDays, alertCountThreshold: dto.alertCountThreshold ?? null,
                alertWindowDays: dto.alertWindowDays ?? null, changeReason: dto.changeReason, exceptionJustification: dto.exceptionJustification ?? null, validFrom: dto.validFrom,
            });
            return (await this.writes.findRuleById(id))!;
        } catch (error) {
            throw mapKpiRuleWriteError(error) ?? error;
        }
    }

    async retire(code: string, dto: RetireKpiRuleDto, actor: AuthUser): Promise<KpiRuleRetiredDto> {
        await this.assertCanEdit(actor, code);
        await this.requireKpi(code);
        const zoneId = dto.deliveryZoneId ?? null;
        const today = todayInOperatingTimeZone();
        if (dto.validTo < today) throw new InvalidKpiRuleDateException(`A rule cannot be closed in the past (validTo ${dto.validTo}, today ${today}).`);

        const open = await this.writes.findOpenRule(code, zoneId);
        if (open === null) throw new KpiRuleNotFoundException();
        if (dto.validTo < open.validFrom) throw new InvalidKpiRuleDateException(`The rule cannot end before it starts (${open.validFrom}).`);

        try {
            const closedId = await this.writes.closeOpenRule(code, zoneId, dto.validTo, actor.id, dto.reason);
            if (closedId === null) throw new KpiRuleNotFoundException();
            return { code, deliveryZoneId: zoneId, ruleVersionId: closedId, validTo: dto.validTo };
        } catch (error) {
            throw mapKpiRuleWriteError(error) ?? error;
        }
    }

    private async requireKpi(code: string): Promise<KpiDefinition> {
        const kpi = await this.reads.findKpiByCode(code);
        if (kpi === null) throw new KpiNotFoundException();
        return kpi;
    }
}
