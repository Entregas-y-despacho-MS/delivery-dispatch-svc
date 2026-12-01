import { describe, expect, it } from 'vitest';
import { QueryFailedError } from 'typeorm';
import { InvalidKpiRuleDateException, InvalidKpiRuleLimitsException, InvalidKpiRuleScopeException, KpiRuleNotFoundException, KpiRuleOverlapException } from '../exceptions/index.js';
import { mapKpiRuleWriteError } from './kpi-rule-db-errors.js';

const failure = (driver: { code: string; message?: string; constraint?: string }) => new QueryFailedError('INSERT', [], Object.assign(new Error(driver.message ?? 'db'), driver));

describe('mapKpiRuleWriteError', () => {
    it('maps the exclusion constraint to a conflict', () => {
        expect(mapKpiRuleWriteError(failure({ code: '23P01' }))).toBeInstanceOf(KpiRuleOverlapException);
    });

    it('maps the trigger messages of ST-388.1 to the limits or the date error, without the technical prefix', () => {
        const limits = mapKpiRuleWriteError(failure({ code: 'P0001', message: 'kpi_rule_versions: the critical limit must be on the worse side of the target' }))!;
        expect(limits).toBeInstanceOf(InvalidKpiRuleLimitsException);
        expect((limits as InvalidKpiRuleLimitsException).message).toBe('The critical limit must be on the worse side of the target');
        expect(mapKpiRuleWriteError(failure({ code: 'P0001', message: 'kpi_rule_versions: a percentage cannot exceed 100' }))).toBeInstanceOf(InvalidKpiRuleLimitsException);
        expect(mapKpiRuleWriteError(failure({ code: 'P0001', message: 'kpi_rule_versions: a rule cannot start in the past (valid_from 2020-01-01, today 2026-11-30)' }))).toBeInstanceOf(InvalidKpiRuleDateException);
        expect(mapKpiRuleWriteError(failure({ code: 'P0001', message: 'kpi_rule_versions: a rule cannot be closed in the past' }))).toBeInstanceOf(InvalidKpiRuleDateException);
    });

    it('maps the range and closing checks to the date error and any other check to the limits error', () => {
        expect(mapKpiRuleWriteError(failure({ code: '23514', constraint: 'chk_kpi_rule_versions_range' }))).toBeInstanceOf(InvalidKpiRuleDateException);
        expect(mapKpiRuleWriteError(failure({ code: '23514', constraint: 'chk_kpi_rule_versions_values' }))).toBeInstanceOf(InvalidKpiRuleLimitsException);
    });

    it('maps a version closed by somebody else first to 404 and a zone or user deleted meanwhile to a 400', () => {
        expect(mapKpiRuleWriteError(failure({ code: 'P0001', message: 'kpi_rule_versions is append-only: only an open version can be closed' }))).toBeInstanceOf(KpiRuleNotFoundException);
        expect(mapKpiRuleWriteError(failure({ code: '23503', constraint: 'kpi_rule_versions_delivery_zone_id_fkey' }))).toBeInstanceOf(InvalidKpiRuleScopeException);
    });

    it('leaves anything else alone: other triggers, other codes and errors that are not a query failure', () => {
        expect(mapKpiRuleWriteError(failure({ code: 'P0001', message: 'another_table: x' }))).toBeNull();
        expect(mapKpiRuleWriteError(failure({ code: '40001' }))).toBeNull();
        expect(mapKpiRuleWriteError(new Error('boom'))).toBeNull();
    });
});
