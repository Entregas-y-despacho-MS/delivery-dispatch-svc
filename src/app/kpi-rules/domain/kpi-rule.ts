import { KpiBetterDirection, type KpiRuleLimits } from './kpi-status.js';

/**
 * One version of the rule of an indicator, as `kpi_rule_versions` (ST-388.1) keeps it. The database returns NUMERIC as text and
 * the dates are read as `YYYY-MM-DD` text (`to_char`), never as a JS `Date`, which would shift the Bolivia day.
 */
export interface KpiRule {
    ruleVersionId: number;
    /** `null` is the global rule; a number is the exception of that zone. */
    deliveryZoneId: number | null;
    targetValue: number;
    criticalValue: number;
    minSample: number;
    evaluationWindowDays: number;
    alertCountThreshold: number | null;
    alertWindowDays: number | null;
    changeReason: string;
    exceptionJustification: string | null;
    /** First Bolivia day in force. */
    validFrom: string;
    /** First Bolivia day no longer in force; `null` while it is open. */
    validTo: string | null;
}

export interface KpiDefinition {
    kpiId: number;
    code: string;
    name: string;
    betterDirection: KpiBetterDirection;
    unit: string;
}

/** Row of a rule version, with the columns of `RULE_COLUMNS` under `prefix`. */
export type KpiRuleRow = Record<string, unknown>;

/** Columns of a rule version (`alias`) under a prefix, so a version and the one it replaced can come in one row. */
export function ruleColumns(alias: string, prefix: string): string {
    return [
        `${alias}.kpi_rule_version_id AS ${prefix}kpi_rule_version_id`,
        `${alias}.delivery_zone_id AS ${prefix}delivery_zone_id`,
        `${alias}.target_value AS ${prefix}target_value`,
        `${alias}.critical_value AS ${prefix}critical_value`,
        `${alias}.min_sample AS ${prefix}min_sample`,
        `${alias}.evaluation_window_days AS ${prefix}evaluation_window_days`,
        `${alias}.alert_count_threshold AS ${prefix}alert_count_threshold`,
        `${alias}.alert_window_days AS ${prefix}alert_window_days`,
        `${alias}.change_reason AS ${prefix}change_reason`,
        `${alias}.exception_justification AS ${prefix}exception_justification`,
        `to_char(${alias}.valid_from, 'YYYY-MM-DD') AS ${prefix}valid_from`,
        `to_char(${alias}.valid_to, 'YYYY-MM-DD') AS ${prefix}valid_to`,
    ].join(', ');
}

const nullableNumber = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

/** The rule under `prefix` in the row, or `null` when the row has none (a LEFT JOIN that found nothing). */
export function mapRule(row: KpiRuleRow, prefix = ''): KpiRule | null {
    const id = row[`${prefix}kpi_rule_version_id`];
    if (id === null || id === undefined) return null;
    return {
        ruleVersionId: Number(id),
        deliveryZoneId: nullableNumber(row[`${prefix}delivery_zone_id`]),
        targetValue: Number(row[`${prefix}target_value`]),
        criticalValue: Number(row[`${prefix}critical_value`]),
        minSample: Number(row[`${prefix}min_sample`]),
        evaluationWindowDays: Number(row[`${prefix}evaluation_window_days`]),
        alertCountThreshold: nullableNumber(row[`${prefix}alert_count_threshold`]),
        alertWindowDays: nullableNumber(row[`${prefix}alert_window_days`]),
        changeReason: String(row[`${prefix}change_reason`]),
        exceptionJustification: (row[`${prefix}exception_justification`] as string | null) ?? null,
        validFrom: String(row[`${prefix}valid_from`]),
        validTo: (row[`${prefix}valid_to`] as string | null) ?? null,
    };
}

/** The part of a rule that decides the status. */
export function toRuleLimits(rule: KpiRule): KpiRuleLimits {
    return { ruleVersionId: rule.ruleVersionId, targetValue: rule.targetValue, criticalValue: rule.criticalValue, minSample: rule.minSample };
}
