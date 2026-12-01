import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { describe, expect, it } from 'vitest';
import { CreateKpiRuleVersionDto, FindKpiRuleEditorsParamsDto, GrantKpiRuleEditorDto, RetireKpiRuleDto } from './kpi-rule-write.dto.js';

const errorsOf = <T extends object>(cls: new () => T, plain: Record<string, unknown>) => validateSync(plainToInstance(cls, plain)).flatMap((e) => Object.values(e.constraints ?? {}));
const VALID = { targetValue: 90, criticalValue: 80, minSample: 10, evaluationWindowDays: 30, changeReason: 'Línea base', validFrom: '2026-12-01' };

describe('CreateKpiRuleVersionDto', () => {
    it('accepts a complete rule, with or without the optional fields', () => {
        expect(errorsOf(CreateKpiRuleVersionDto, VALID)).toEqual([]);
        expect(errorsOf(CreateKpiRuleVersionDto, { ...VALID, deliveryZoneId: 3, exceptionJustification: 'Zona rural', alertCountThreshold: 3, alertWindowDays: 7 })).toEqual([]);
        expect(errorsOf(CreateKpiRuleVersionDto, { ...VALID, deliveryZoneId: null, alertCountThreshold: null, alertWindowDays: null, exceptionJustification: null })).toEqual([]);
    });

    it('rejects a missing required field', () => {
        for (const key of Object.keys(VALID)) {
            const { [key]: _removed, ...rest } = VALID as Record<string, unknown>;
            expect(errorsOf(CreateKpiRuleVersionDto, rest)).not.toEqual([]);
        }
    });

    it('rejects negative values, more than two decimals and values given as text', () => {
        expect(errorsOf(CreateKpiRuleVersionDto, { ...VALID, targetValue: -1 })).not.toEqual([]);
        expect(errorsOf(CreateKpiRuleVersionDto, { ...VALID, criticalValue: 80.123 })).not.toEqual([]);
        expect(errorsOf(CreateKpiRuleVersionDto, { ...VALID, targetValue: '90' })).not.toEqual([]);
        expect(errorsOf(CreateKpiRuleVersionDto, { ...VALID, targetValue: 90.25 })).toEqual([]);
    });

    it('rejects a sample or window below 1, a window above 366 and a fractional sample', () => {
        expect(errorsOf(CreateKpiRuleVersionDto, { ...VALID, minSample: 0 })).not.toEqual([]);
        expect(errorsOf(CreateKpiRuleVersionDto, { ...VALID, minSample: 2.5 })).not.toEqual([]);
        expect(errorsOf(CreateKpiRuleVersionDto, { ...VALID, evaluationWindowDays: 367 })).not.toEqual([]);
    });

    it('rejects a blank reason, which is trimmed first, and a reason above 500 characters', () => {
        expect(errorsOf(CreateKpiRuleVersionDto, { ...VALID, changeReason: '   ' })).not.toEqual([]);
        expect(errorsOf(CreateKpiRuleVersionDto, { ...VALID, changeReason: 'x'.repeat(501) })).not.toEqual([]);
    });

    it('rejects an impossible start date', () => {
        expect(errorsOf(CreateKpiRuleVersionDto, { ...VALID, validFrom: '2026-02-30' })).not.toEqual([]);
        expect(errorsOf(CreateKpiRuleVersionDto, { ...VALID, validFrom: '01/12/2026' })).not.toEqual([]);
    });
});

describe('RetireKpiRuleDto, GrantKpiRuleEditorDto, FindKpiRuleEditorsParamsDto', () => {
    it('needs the day and the reason to retire', () => {
        expect(errorsOf(RetireKpiRuleDto, { validTo: '2026-12-31', reason: 'Se revisa la meta' })).toEqual([]);
        expect(errorsOf(RetireKpiRuleDto, { validTo: '2026-12-31', reason: ' ' })).not.toEqual([]);
        expect(errorsOf(RetireKpiRuleDto, { reason: 'x' })).not.toEqual([]);
    });

    it('needs the indicator, the user and the reason to grant', () => {
        expect(errorsOf(GrantKpiRuleEditorDto, { kpiCode: 'delivery_promise_compliance', userId: 7, reason: 'Responsable' })).toEqual([]);
        expect(errorsOf(GrantKpiRuleEditorDto, { kpiCode: 'delivery_promise_compliance', userId: 0, reason: 'x' })).not.toEqual([]);
        expect(errorsOf(GrantKpiRuleEditorDto, { kpiCode: '', userId: 7, reason: 'x' })).not.toEqual([]);
        expect(errorsOf(GrantKpiRuleEditorDto, { kpiCode: 'a', userId: 7, reason: '' })).not.toEqual([]);
    });

    it('reads the list filters from the query string', () => {
        const params = plainToInstance(FindKpiRuleEditorsParamsDto, { userId: '7', includeRevoked: 'true' });
        expect(params).toMatchObject({ userId: 7, includeRevoked: true });
        expect(validateSync(params)).toEqual([]);
    });
});
