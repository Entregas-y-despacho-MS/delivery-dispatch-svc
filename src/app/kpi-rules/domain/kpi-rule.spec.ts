import { describe, expect, it } from 'vitest';
import { mapRule, ruleColumns, toRuleLimits } from './kpi-rule.js';

const ROW = {
    kpi_rule_version_id: 5, delivery_zone_id: null, target_value: '90.00', critical_value: '80.50', min_sample: 10, evaluation_window_days: 30,
    alert_count_threshold: null, alert_window_days: null, change_reason: 'Línea base', exception_justification: null, valid_from: '2026-11-30', valid_to: null,
};

describe('mapRule', () => {
    it('reads NUMERIC text as numbers and keeps the dates as text', () => {
        expect(mapRule(ROW)).toEqual({
            ruleVersionId: 5, deliveryZoneId: null, targetValue: 90, criticalValue: 80.5, minSample: 10, evaluationWindowDays: 30,
            alertCountThreshold: null, alertWindowDays: null, changeReason: 'Línea base', exceptionJustification: null, validFrom: '2026-11-30', validTo: null,
        });
    });

    it('is null when the join found no rule, with or without a prefix', () => {
        expect(mapRule({ ...ROW, kpi_rule_version_id: null })).toBeNull();
        expect(mapRule({ prev_kpi_rule_version_id: null }, 'prev_')).toBeNull();
    });

    it('reads the rule under a prefix', () => {
        const row = Object.fromEntries(Object.entries(ROW).map(([key, value]) => [`prev_${key}`, value]));
        expect(mapRule(row, 'prev_')?.ruleVersionId).toBe(5);
    });

    it('reads an exception with its zone and the optional alert', () => {
        const rule = mapRule({ ...ROW, delivery_zone_id: 3, exception_justification: 'Zona rural', alert_count_threshold: 4, alert_window_days: 7 })!;
        expect(rule).toMatchObject({ deliveryZoneId: 3, exceptionJustification: 'Zona rural', alertCountThreshold: 4, alertWindowDays: 7 });
    });
});

describe('toRuleLimits / ruleColumns', () => {
    it('keeps only what decides the status', () => {
        expect(toRuleLimits(mapRule(ROW)!)).toEqual({ ruleVersionId: 5, targetValue: 90, criticalValue: 80.5, minSample: 10 });
    });

    it('reads the dates as text so the Bolivia day is never shifted', () => {
        expect(ruleColumns('v', '')).toContain("to_char(v.valid_from, 'YYYY-MM-DD') AS valid_from");
        expect(ruleColumns('p', 'prev_')).toContain('p.kpi_rule_version_id AS prev_kpi_rule_version_id');
    });
});
