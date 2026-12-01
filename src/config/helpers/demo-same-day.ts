/**
 * DEMO ONLY (branch `demo/mismo-dia`, never merged). `DEMO_SAME_DAY=true` lets a route be planned and run
 * on the SAME day, so the KPI can be shown changing live. Off by default: with it off every decision point
 * behaves exactly as in `dev`.
 *
 * The pure domain functions (calendar, eligibility, validator) have no Nest, so they read this module-level
 * switch. `AppConfig` is the only production writer (from the `DEMO_SAME_DAY` env var); tests flip it with
 * `setDemoSameDay`.
 */
let enabled = false;

export function isDemoSameDay(): boolean {
    return enabled;
}

export function setDemoSameDay(value: boolean): void {
    enabled = value;
}
