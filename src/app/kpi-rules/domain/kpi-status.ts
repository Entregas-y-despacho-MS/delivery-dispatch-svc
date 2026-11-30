/**
 * Semantic status of an indicator (ST-388.2, ES-388): one pure function that turns a value, its sample and the rule in
 * force into the state every screen, API response and export shows. The API, the web and the export all take the status
 * and the rule version from here, so none of them recomputes the colour on its own.
 *
 * The rule is the one `kpi_rule_in_force(code, zone, day)` returns (ST-388.1). The caller picks the day: for a past period
 * it is the last day of the period, so a later rule never repaints the past. The direction comes from `kpis.better_direction`
 * and is never a free field.
 */
export enum KpiBetterDirection {
    HIGHER = 'higher',
    LOWER  = 'lower',
}

export enum KpiStatus {
    /** En meta / verde. */
    ON_TARGET   = 'on_target',
    /** Alerta / ámbar. */
    WARNING     = 'warning',
    /** Crítico / rojo. */
    CRITICAL    = 'critical',
    /** Sin datos / gris: the value cannot be judged (N/D). */
    NO_DATA     = 'no_data',
    /** Informativo / azul: no rule in force, the value is shown without a verdict. */
    INFORMATIVE = 'informative',
}

/** The text that goes with the colour: the status is never conveyed by colour alone. */
export const KPI_STATUS_LABEL: Readonly<Record<KpiStatus, string>> = {
    [KpiStatus.ON_TARGET]:   'En meta',
    [KpiStatus.WARNING]:     'Alerta',
    [KpiStatus.CRITICAL]:    'Crítico',
    [KpiStatus.NO_DATA]:     'Sin datos',
    [KpiStatus.INFORMATIVE]: 'Informativo',
};

export const KpiStatusReason = {
    /** There is no rule in force for the indicator on that day. */
    NO_RULE:              'no_rule',
    /** The indicator has nothing to measure in the period (no cases). */
    NO_CASES:             'no_cases',
    /** The value could not be computed (N/D); the cause the indicator gave travels in `detail`. */
    VALUE_UNAVAILABLE:    'value_unavailable',
    /** The sample is smaller than the rule's minimum, so it is not judged against the target. */
    SAMPLE_BELOW_MINIMUM: 'sample_below_minimum',
} as const;
export type KpiStatusReasonValue = (typeof KpiStatusReason)[keyof typeof KpiStatusReason];

/** The part of a rule version that decides the status. */
export interface KpiRuleLimits {
    ruleVersionId: number;
    targetValue: number;
    criticalValue: number;
    minSample: number;
}

export interface KpiStatusInput {
    direction: KpiBetterDirection;
    /** Rule in force on the evaluation day; `null` when there is none. */
    rule: KpiRuleLimits | null;
    /** `null` when the indicator has no value (N/D or nothing to measure). */
    value: number | null;
    /** Cases behind the value (`n` of the indicator). */
    sample: number;
    /** When the indicator itself says it cannot be told (N/D), its cause. */
    unavailableReason?: string | null;
}

export interface KpiStatusResult {
    status: KpiStatus;
    /** Text of the status. */
    label: string;
    /** Why the status is Sin datos or Informativo; `null` when the value was judged. */
    reason: KpiStatusReasonValue | null;
    /** Cause given by the indicator for a N/D, when there is one. */
    detail: string | null;
    /** Version of the rule that decided; `null` when there was no rule. The same version goes to the API, the web and the export. */
    ruleVersionId: number | null;
}

function result(status: KpiStatus, rule: KpiRuleLimits | null, reason: KpiStatusReasonValue | null = null, detail: string | null = null): KpiStatusResult {
    return { status, label: KPI_STATUS_LABEL[status], reason, detail, ruleVersionId: rule?.ruleVersionId ?? null };
}

/**
 * Order of the checks: no rule is Informativo whatever the value; then a value that cannot be told or has nothing to
 * measure, then a sample below the minimum, and only then the value against the target and the critical limit.
 *
 * Higher is better: on target from `targetValue` up, critical strictly below `criticalValue`, warning in between.
 * Lower is better: on target up to `targetValue`, critical strictly above `criticalValue`, warning in between.
 * With both limits equal there is no warning band.
 */
export function evaluateKpiStatus(input: KpiStatusInput): KpiStatusResult {
    const { rule, value, sample, direction } = input;
    if (rule === null) return result(KpiStatus.INFORMATIVE, null, KpiStatusReason.NO_RULE);

    if (input.unavailableReason) return result(KpiStatus.NO_DATA, rule, KpiStatusReason.VALUE_UNAVAILABLE, input.unavailableReason);
    if (value === null || !Number.isFinite(value)) {
        return result(KpiStatus.NO_DATA, rule, sample > 0 ? KpiStatusReason.VALUE_UNAVAILABLE : KpiStatusReason.NO_CASES);
    }
    if (sample < rule.minSample) return result(KpiStatus.NO_DATA, rule, KpiStatusReason.SAMPLE_BELOW_MINIMUM);

    if (direction === KpiBetterDirection.HIGHER) {
        if (value >= rule.targetValue) return result(KpiStatus.ON_TARGET, rule);
        return result(value < rule.criticalValue ? KpiStatus.CRITICAL : KpiStatus.WARNING, rule);
    }
    if (value <= rule.targetValue) return result(KpiStatus.ON_TARGET, rule);
    return result(value > rule.criticalValue ? KpiStatus.CRITICAL : KpiStatus.WARNING, rule);
}
