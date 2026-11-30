import { Injectable } from '@nestjs/common';
import { todayInOperatingTimeZone } from '../../../modules/dispatch/dispatches/utils/operating-date.util.js';
import { toRuleLimits } from '../domain/kpi-rule.js';
import { evaluateKpiStatus } from '../domain/kpi-status.js';
import type { KpiEvaluationDto, KpiRuleHistoryDto, KpiRulesListDto } from '../dto/kpi-rules-response.dto.js';
import type { KpiRuleEvaluateParamsDto } from '../dto/kpi-rules-params.dto.js';
import { KpiNotFoundException } from '../exceptions/index.js';
import { KpiRulesRepository } from '../repositories/kpi-rules.repository.js';

/**
 * ST-388.2 (ES-388) — reads of the rules of the seven indicators and the semantic status. The rule in force is always the one the
 * database returns for a Bolivia day (`kpi_rule_in_force`), and the status always comes from `evaluateKpiStatus`, so every consumer
 * gets the same status and the same rule version.
 */
@Injectable()
export class KpiRulesService {
    constructor(private readonly rules: KpiRulesRepository) {}

    /** The seven indicators with the rule in force on `date` (today in Bolivia by default) for the zone. */
    async list(zoneId: number | null, date?: string): Promise<KpiRulesListDto> {
        const day = date ?? todayInOperatingTimeZone();
        const rows = await this.rules.findRulesInForce(day, zoneId);
        return { day, zoneId, items: rows.map(({ kpi, rule }) => ({ code: kpi.code, name: kpi.name, betterDirection: kpi.betterDirection, unit: kpi.unit, rule })) };
    }

    async history(code: string, zoneId: number | null): Promise<KpiRuleHistoryDto> {
        await this.requireKpi(code);
        return { code, entries: await this.rules.findHistory(code, zoneId) };
    }

    /**
     * Judges a value against the rule in force on the day. For a past period the caller passes its last day, and the rule of that day
     * answers, so a rule created later does not repaint it. No rule in force is «Informativo», never an error.
     */
    async evaluate(code: string, params: KpiRuleEvaluateParamsDto): Promise<KpiEvaluationDto> {
        const kpi = await this.requireKpi(code);
        const day = params.date ?? todayInOperatingTimeZone();
        const zoneId = params.zoneId ?? null;
        const rule = await this.rules.findRuleInForce(code, day, zoneId);
        const value = params.value ?? null;
        const sample = params.sample ?? 0;
        const result = evaluateKpiStatus({ direction: kpi.betterDirection, rule: rule ? toRuleLimits(rule) : null, value, sample, unavailableReason: params.unavailableReason ?? null });
        return { code, betterDirection: kpi.betterDirection, day, zoneId, value, sample, ...result, rule };
    }

    private async requireKpi(code: string) {
        const kpi = await this.rules.findKpiByCode(code);
        if (kpi === null) throw new KpiNotFoundException();
        return kpi;
    }
}
