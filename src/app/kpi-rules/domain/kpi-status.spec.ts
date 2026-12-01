import { describe, expect, it } from 'vitest';
import { evaluateKpiStatus, KPI_STATUS_LABEL, KpiBetterDirection, KpiStatus, KpiStatusReason, type KpiRuleLimits } from './kpi-status.js';

const HIGHER = KpiBetterDirection.HIGHER;
const LOWER = KpiBetterDirection.LOWER;
/** Higher is better: on target from 90, critical below 80. */
const RULE_HIGHER: KpiRuleLimits = { ruleVersionId: 7, targetValue: 90, criticalValue: 80, minSample: 10 };
/** Lower is better: on target up to 5, critical above 10. */
const RULE_LOWER: KpiRuleLimits = { ruleVersionId: 8, targetValue: 5, criticalValue: 10, minSample: 10 };

const higher = (value: number | null, sample = 50, rule: KpiRuleLimits | null = RULE_HIGHER) => evaluateKpiStatus({ direction: HIGHER, rule, value, sample });
const lower = (value: number | null, sample = 50, rule: KpiRuleLimits | null = RULE_LOWER) => evaluateKpiStatus({ direction: LOWER, rule, value, sample });

describe('evaluateKpiStatus — higher is better', () => {
    it('is on target from the target up, limit included', () => {
        expect(higher(90).status).toBe(KpiStatus.ON_TARGET);
        expect(higher(100).status).toBe(KpiStatus.ON_TARGET);
    });

    it('is a warning between the target and the critical limit, the critical limit included', () => {
        expect(higher(89.9).status).toBe(KpiStatus.WARNING);
        expect(higher(80).status).toBe(KpiStatus.WARNING);
    });

    it('is critical strictly below the critical limit', () => {
        expect(higher(79.9).status).toBe(KpiStatus.CRITICAL);
        expect(higher(0).status).toBe(KpiStatus.CRITICAL);
    });

    it('with equal limits there is no warning band', () => {
        const rule = { ...RULE_HIGHER, targetValue: 85, criticalValue: 85 };
        expect(higher(85, 50, rule).status).toBe(KpiStatus.ON_TARGET);
        expect(higher(84.9, 50, rule).status).toBe(KpiStatus.CRITICAL);
    });
});

describe('evaluateKpiStatus — lower is better', () => {
    it('is on target up to the target, limit included', () => {
        expect(lower(5).status).toBe(KpiStatus.ON_TARGET);
        expect(lower(0).status).toBe(KpiStatus.ON_TARGET);
    });

    it('is a warning between the target and the critical limit, the critical limit included', () => {
        expect(lower(5.1).status).toBe(KpiStatus.WARNING);
        expect(lower(10).status).toBe(KpiStatus.WARNING);
    });

    it('is critical strictly above the critical limit', () => {
        expect(lower(10.1).status).toBe(KpiStatus.CRITICAL);
    });

    it('with equal limits there is no warning band', () => {
        const rule = { ...RULE_LOWER, targetValue: 7, criticalValue: 7 };
        expect(lower(7, 50, rule).status).toBe(KpiStatus.ON_TARGET);
        expect(lower(7.1, 50, rule).status).toBe(KpiStatus.CRITICAL);
    });
});

describe('evaluateKpiStatus — no rule, no value, small sample', () => {
    it('is Informativo without a rule, whatever the value or the sample', () => {
        for (const value of [0, 55, 100, null]) {
            expect(higher(value, 50, null)).toEqual({ status: KpiStatus.INFORMATIVE, label: 'Informativo', reason: KpiStatusReason.NO_RULE, detail: null, ruleVersionId: null });
        }
        expect(higher(10, 0, null).status).toBe(KpiStatus.INFORMATIVE);
    });

    it('is Sin datos with a sample below the minimum, and judges it from the minimum on', () => {
        expect(higher(95, 9)).toMatchObject({ status: KpiStatus.NO_DATA, reason: KpiStatusReason.SAMPLE_BELOW_MINIMUM, ruleVersionId: 7 });
        expect(higher(95, 10).status).toBe(KpiStatus.ON_TARGET);
    });

    it('a small sample is Sin datos even when the value would be critical', () => {
        expect(higher(0, 3).status).toBe(KpiStatus.NO_DATA);
        expect(lower(100, 3).status).toBe(KpiStatus.NO_DATA);
    });

    it('is Sin datos with no value and no cases, not a verdict', () => {
        expect(higher(null, 0)).toMatchObject({ status: KpiStatus.NO_DATA, reason: KpiStatusReason.NO_CASES });
    });

    it('is Sin datos when the indicator cannot be told, and keeps its cause', () => {
        const status = evaluateKpiStatus({ direction: HIGHER, rule: RULE_HIGHER, value: null, sample: 40, unavailableReason: 'attempt_coverage_incomplete' });
        expect(status).toMatchObject({ status: KpiStatus.NO_DATA, reason: KpiStatusReason.VALUE_UNAVAILABLE, detail: 'attempt_coverage_incomplete' });
    });

    it('a value that is not a finite number is Sin datos', () => {
        expect(higher(Number.NaN, 50).status).toBe(KpiStatus.NO_DATA);
        expect(higher(null, 50)).toMatchObject({ status: KpiStatus.NO_DATA, reason: KpiStatusReason.VALUE_UNAVAILABLE });
    });

    it('an indicator that says N/D wins even when its value is present', () => {
        const status = evaluateKpiStatus({ direction: HIGHER, rule: RULE_HIGHER, value: 95, sample: 40, unavailableReason: 'rating_not_authorized' });
        expect(status.status).toBe(KpiStatus.NO_DATA);
    });
});

describe('evaluateKpiStatus — result', () => {
    it('carries the text of the status and the version of the rule that decided', () => {
        expect(higher(95)).toEqual({ status: KpiStatus.ON_TARGET, label: 'En meta', reason: null, detail: null, ruleVersionId: 7 });
        expect(lower(7)).toEqual({ status: KpiStatus.WARNING, label: 'Alerta', reason: null, detail: null, ruleVersionId: 8 });
        expect(higher(10)).toMatchObject({ label: 'Crítico', ruleVersionId: 7 });
    });

    it('has a text for every status', () => {
        expect(Object.values(KpiStatus).every((status) => KPI_STATUS_LABEL[status].length > 0)).toBe(true);
    });

    it('the same inputs give the same result', () => {
        expect(higher(85)).toEqual(higher(85));
    });
});
