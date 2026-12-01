import { KpiBetterDirection } from './kpi-status.js';

/**
 * Checks of a new rule version that the API makes before writing, to answer a clear 400. The database repeats the ones that cannot
 * be skipped (a trigger and CHECK constraints of ST-388.1), so a race or a direct write still cannot store an invalid rule.
 * Each function returns the message of the first violation, or `null`.
 */

/** A percentage goes from 0 to 100; the critical limit is on the worse side of the target (or equal to it: no warning band). */
export function limitsViolation(spec: { direction: KpiBetterDirection; unit: string; targetValue: number; criticalValue: number }): string | null {
    const { direction, unit, targetValue, criticalValue } = spec;
    if (unit === 'percent' && (targetValue > 100 || criticalValue > 100)) return 'A percentage target and critical limit cannot exceed 100.';
    if (direction === KpiBetterDirection.HIGHER && criticalValue > targetValue) return 'For an indicator that improves upward, the critical limit must not be above the target.';
    if (direction === KpiBetterDirection.LOWER && criticalValue < targetValue) return 'For an indicator that improves downward, the critical limit must not be below the target.';
    return null;
}

/** The extra alert is a pair: how many events and within how many days. One without the other means nothing. */
export function alertViolation(spec: { alertCountThreshold?: number | null; alertWindowDays?: number | null }): string | null {
    const hasCount = spec.alertCountThreshold !== null && spec.alertCountThreshold !== undefined;
    const hasWindow = spec.alertWindowDays !== null && spec.alertWindowDays !== undefined;
    return hasCount === hasWindow ? null : 'The extra alert needs both the number of events and the days of its window, or neither.';
}

/** A zone exception needs its justification; the global rule has none. */
export function scopeViolation(spec: { deliveryZoneId?: number | null; exceptionJustification?: string | null }): string | null {
    const isException = spec.deliveryZoneId !== null && spec.deliveryZoneId !== undefined;
    const hasJustification = typeof spec.exceptionJustification === 'string' && spec.exceptionJustification.trim().length > 0;
    if (isException && !hasJustification) return 'An exception for a zone needs a justification.';
    if (!isException && spec.exceptionJustification !== null && spec.exceptionJustification !== undefined) return 'The global rule has no exception justification.';
    return null;
}
