import { describe, expect, it, vi } from 'vitest';
import type { KpiDefinition, KpiRule } from '../domain/kpi-rule.js';
import { KpiBetterDirection, KpiStatus, KpiStatusReason } from '../domain/kpi-status.js';
import { KpiNotFoundException } from '../exceptions/index.js';
import { KpiRulesService } from './kpi-rules.service.js';

const HIGHER_KPI: KpiDefinition = { kpiId: 1, code: 'delivery_promise_compliance', name: 'Promesas de entrega cumplidas', betterDirection: KpiBetterDirection.HIGHER, unit: 'percent' };
const LOWER_KPI: KpiDefinition = { kpiId: 3, code: 'execution_incident_rate', name: 'Despachos ejecutados con incidencia', betterDirection: KpiBetterDirection.LOWER, unit: 'percent' };

function rule(overrides: Partial<KpiRule> = {}): KpiRule {
    return {
        ruleVersionId: 11, deliveryZoneId: null, targetValue: 90, criticalValue: 80, minSample: 10, evaluationWindowDays: 30,
        alertCountThreshold: null, alertWindowDays: null, changeReason: 'Línea base aprobada', exceptionJustification: null, validFrom: '2026-11-01', validTo: null, ...overrides,
    };
}

function build(kpi: KpiDefinition | null, inForce: KpiRule | null) {
    const repo = {
        findKpis: vi.fn(),
        findKpiByCode: vi.fn().mockResolvedValue(kpi),
        findRulesInForce: vi.fn().mockResolvedValue(kpi ? [{ kpi, rule: inForce }] : []),
        findRuleInForce: vi.fn().mockResolvedValue(inForce),
        findHistory: vi.fn().mockResolvedValue([]),
    };
    return { repo, service: new KpiRulesService(repo as never) };
}

describe('KpiRulesService.list', () => {
    it('reads the rules for the day asked and shapes each indicator', async () => {
        const { repo, service } = build(HIGHER_KPI, rule());
        const result = await service.list(4, '2026-11-15');
        expect(repo.findRulesInForce).toHaveBeenCalledWith('2026-11-15', 4);
        expect(result).toMatchObject({ day: '2026-11-15', zoneId: 4 });
        expect(result.items[0]).toMatchObject({ code: 'delivery_promise_compliance', betterDirection: 'higher', unit: 'percent', rule: { ruleVersionId: 11 } });
    });

    it('defaults to today in Bolivia and shows no rule as null (informative)', async () => {
        const { repo, service } = build(HIGHER_KPI, null);
        const result = await service.list(null);
        expect(result.day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(repo.findRulesInForce).toHaveBeenCalledWith(result.day, null);
        expect(result.items[0]!.rule).toBeNull();
    });
});

describe('KpiRulesService.history', () => {
    it('returns the entries of the indicator and passes the zone filter', async () => {
        const { repo, service } = build(HIGHER_KPI, null);
        const result = await service.history('delivery_promise_compliance', 7);
        expect(repo.findHistory).toHaveBeenCalledWith('delivery_promise_compliance', 7);
        expect(result).toEqual({ code: 'delivery_promise_compliance', entries: [] });
    });

    it('is 404 for an unknown indicator and reads nothing else', async () => {
        const { repo, service } = build(null, null);
        await expect(service.history('nope', null)).rejects.toBeInstanceOf(KpiNotFoundException);
        expect(repo.findHistory).not.toHaveBeenCalled();
    });
});

describe('KpiRulesService.evaluate', () => {
    it('judges a higher-is-better value against the rule and returns its version', async () => {
        const { service } = build(HIGHER_KPI, rule());
        const result = await service.evaluate('delivery_promise_compliance', { value: 85, sample: 40, date: '2026-11-20' });
        expect(result).toMatchObject({ status: KpiStatus.WARNING, label: 'Alerta', ruleVersionId: 11, day: '2026-11-20', value: 85, sample: 40, rule: { ruleVersionId: 11 } });
    });

    it('uses the direction of the indicator: a lower-is-better value above the critical limit is critical', async () => {
        const { service } = build(LOWER_KPI, rule({ targetValue: 5, criticalValue: 10 }));
        expect((await service.evaluate('execution_incident_rate', { value: 12, sample: 40 })).status).toBe(KpiStatus.CRITICAL);
    });

    it('asks for the rule of the day and the zone it was given (a past date keeps its rule)', async () => {
        const { repo, service } = build(HIGHER_KPI, rule());
        await service.evaluate('delivery_promise_compliance', { value: 95, sample: 40, date: '2026-10-31', zoneId: 5 });
        expect(repo.findRuleInForce).toHaveBeenCalledWith('delivery_promise_compliance', '2026-10-31', 5);
    });

    it('is Informativo when no rule is in force, without a version', async () => {
        const { service } = build(HIGHER_KPI, null);
        const result = await service.evaluate('delivery_promise_compliance', { value: 10, sample: 40 });
        expect(result).toMatchObject({ status: KpiStatus.INFORMATIVE, reason: KpiStatusReason.NO_RULE, ruleVersionId: null, rule: null });
    });

    it('is Sin datos below the minimum sample', async () => {
        const { service } = build(HIGHER_KPI, rule());
        expect(await service.evaluate('delivery_promise_compliance', { value: 99, sample: 3 })).toMatchObject({ status: KpiStatus.NO_DATA, reason: KpiStatusReason.SAMPLE_BELOW_MINIMUM });
    });

    it('is Sin datos without a value and keeps the cause the indicator gave', async () => {
        const { service } = build(HIGHER_KPI, rule());
        const result = await service.evaluate('delivery_promise_compliance', { sample: 40, unavailableReason: 'attempt_coverage_incomplete' });
        expect(result).toMatchObject({ status: KpiStatus.NO_DATA, reason: KpiStatusReason.VALUE_UNAVAILABLE, detail: 'attempt_coverage_incomplete', value: null });
    });

    it('is 404 for an unknown indicator', async () => {
        const { service } = build(null, null);
        await expect(service.evaluate('nope', { value: 1, sample: 1 })).rejects.toBeInstanceOf(KpiNotFoundException);
    });
});
