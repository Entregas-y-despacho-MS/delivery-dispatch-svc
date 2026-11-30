import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { describe, expect, it } from 'vitest';
import { KpiRuleEvaluateParamsDto, KpiRuleScopeParamsDto } from './kpi-rules-params.dto.js';

const errorsOf = <T extends object>(cls: new () => T, plain: Record<string, unknown>) => validateSync(plainToInstance(cls, plain)).flatMap((e) => Object.values(e.constraints ?? {}));

describe('KpiRuleScopeParamsDto', () => {
    it('accepts no params, a zone and a real date', () => {
        expect(errorsOf(KpiRuleScopeParamsDto, {})).toEqual([]);
        expect(errorsOf(KpiRuleScopeParamsDto, { zoneId: '3', date: '2026-11-30' })).toEqual([]);
    });

    it('rejects an impossible or badly formatted date', () => {
        expect(errorsOf(KpiRuleScopeParamsDto, { date: '2026-02-30' })).not.toEqual([]);
        expect(errorsOf(KpiRuleScopeParamsDto, { date: '30/11/2026' })).not.toEqual([]);
    });

    it('rejects a zone that is not a positive integer within int4', () => {
        for (const zoneId of ['0', '-1', '1.5', 'abc', '2147483648']) expect(errorsOf(KpiRuleScopeParamsDto, { zoneId })).not.toEqual([]);
    });
});

describe('KpiRuleEvaluateParamsDto', () => {
    it('accepts a value and a sample', () => {
        expect(errorsOf(KpiRuleEvaluateParamsDto, { value: '87.5', sample: '40' })).toEqual([]);
        expect(plainToInstance(KpiRuleEvaluateParamsDto, { value: '87.5', sample: '40' })).toMatchObject({ value: 87.5, sample: 40 });
    });

    it('rejects a negative or non-numeric value and a negative or fractional sample', () => {
        expect(errorsOf(KpiRuleEvaluateParamsDto, { value: '-1' })).not.toEqual([]);
        expect(errorsOf(KpiRuleEvaluateParamsDto, { value: 'abc' })).not.toEqual([]);
        expect(errorsOf(KpiRuleEvaluateParamsDto, { sample: '-1' })).not.toEqual([]);
        expect(errorsOf(KpiRuleEvaluateParamsDto, { sample: '2.5' })).not.toEqual([]);
    });

    it('an empty value or sample is no value, not a 0 that gets judged', () => {
        const params = plainToInstance(KpiRuleEvaluateParamsDto, { value: '', sample: '' });
        expect(params.value).toBeUndefined();
        expect(params.sample).toBeUndefined();
        expect(validateSync(params)).toEqual([]);
    });

    it('still rejects text that is not a number', () => {
        expect(errorsOf(KpiRuleEvaluateParamsDto, { value: 'abc' })).not.toEqual([]);
        expect(errorsOf(KpiRuleEvaluateParamsDto, { sample: 'abc' })).not.toEqual([]);
    });

    it('limits the length of the unavailable reason', () => {
        expect(errorsOf(KpiRuleEvaluateParamsDto, { unavailableReason: 'x'.repeat(81) })).not.toEqual([]);
    });
});
