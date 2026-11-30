/**
 * The extra alert of a rule (ST-388.2, ES-388): «`alertCountThreshold` events within `alertWindowDays` days». It counts events of the
 * indicator and says nothing about its value: the status of the indicator and this alert are separate things, and a count is never
 * shown as a KPI.
 */

export interface KpiAlertWindow {
    /** First Bolivia day of the window (YYYY-MM-DD), inclusive. */
    from: string;
    /** Last Bolivia day of the window (YYYY-MM-DD), inclusive: today. */
    to: string;
}

/** The `days` Bolivia days that end today, today included: one day is just today. */
export function alertWindow(today: string, days: number): KpiAlertWindow {
    const [year, month, day] = today.split('-').map(Number) as [number, number, number];
    const first = new Date(Date.UTC(year, month - 1, day - (days - 1)));
    return { from: first.toISOString().slice(0, 10), to: today };
}

/** It fires when the count reaches the threshold (at least that many events). */
export function reachesThreshold(eventCount: number, threshold: number): boolean {
    return eventCount >= threshold;
}

export type KpiEventAlertDetail = {
    kpiCode: string;
    ruleVersionId: number;
    /** Events counted in the window. Never a value of the indicator. */
    eventCount: number;
    threshold: number;
    windowDays: number;
    from: string;
    to: string;
    /** `global`: every zone together; `zone`: the exception of `zoneId`. */
    scope: 'global' | 'zone';
};

export function buildAlertDetail(spec: Omit<KpiEventAlertDetail, 'from' | 'to'> & { window: KpiAlertWindow }): KpiEventAlertDetail {
    const { window, ...rest } = spec;
    return { ...rest, from: window.from, to: window.to };
}
