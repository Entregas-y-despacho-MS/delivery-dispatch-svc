import { QueryFailedError } from 'typeorm';
import { InvalidKpiRuleDateException, InvalidKpiRuleLimitsException, KpiRuleOverlapException } from '../exceptions/index.js';

const PREFIX = /^kpi_rule_versions:\s*/;

/**
 * The rules of ST-388.1 that the database enforces itself (a trigger and constraints) and that the API cannot rule out beforehand
 * when two writes race: they become the same 400/409 the pre-checks give, never a 500. Returns `null` for any other error.
 */
export function mapKpiRuleWriteError(error: unknown): Error | null {
    if (!(error instanceof QueryFailedError)) return null;
    const driver = error.driverError as { code?: string; message?: string; constraint?: string } | undefined;
    if (driver?.code === '23P01') return new KpiRuleOverlapException();
    if (driver?.code === 'P0001' && PREFIX.test(driver.message ?? '')) {
        const message = (driver.message ?? '').replace(PREFIX, '');
        const isLimit = /percentage|critical limit/.test(message);
        const text = message.charAt(0).toUpperCase() + message.slice(1);
        return isLimit ? new InvalidKpiRuleLimitsException(text) : new InvalidKpiRuleDateException(text);
    }
    if (driver?.code === '23514') {
        return driver.constraint === 'chk_kpi_rule_versions_range' || driver.constraint === 'chk_kpi_rule_versions_closing'
            ? new InvalidKpiRuleDateException()
            : new InvalidKpiRuleLimitsException();
    }
    return null;
}
