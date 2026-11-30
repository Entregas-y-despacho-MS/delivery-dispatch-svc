import { describe, expect, it } from 'vitest';
import { alertWindow, buildAlertDetail, reachesThreshold } from './kpi-event-alert.js';

describe('alertWindow', () => {
    it('is just today for a one-day window', () => {
        expect(alertWindow('2026-11-30', 1)).toEqual({ from: '2026-11-30', to: '2026-11-30' });
    });

    it('covers the days that end today, today included', () => {
        expect(alertWindow('2026-11-30', 7)).toEqual({ from: '2026-11-24', to: '2026-11-30' });
    });

    it('crosses months and years', () => {
        expect(alertWindow('2026-03-02', 5)).toEqual({ from: '2026-02-26', to: '2026-03-02' });
        expect(alertWindow('2027-01-03', 10)).toEqual({ from: '2026-12-25', to: '2027-01-03' });
    });

    it('counts a leap day', () => {
        expect(alertWindow('2028-03-01', 3)).toEqual({ from: '2028-02-28', to: '2028-03-01' });
    });
});

describe('reachesThreshold', () => {
    it('fires from the threshold on, not below it', () => {
        expect(reachesThreshold(2, 3)).toBe(false);
        expect(reachesThreshold(3, 3)).toBe(true);
        expect(reachesThreshold(9, 3)).toBe(true);
        expect(reachesThreshold(0, 1)).toBe(false);
    });
});

describe('buildAlertDetail', () => {
    it('keeps the count apart from any value of the indicator', () => {
        const detail = buildAlertDetail({ kpiCode: 'execution_incident_rate', ruleVersionId: 4, eventCount: 5, threshold: 3, windowDays: 7, scope: 'global', window: { from: '2026-11-24', to: '2026-11-30' } });
        expect(detail).toEqual({ kpiCode: 'execution_incident_rate', ruleVersionId: 4, eventCount: 5, threshold: 3, windowDays: 7, scope: 'global', from: '2026-11-24', to: '2026-11-30' });
        expect(Object.keys(detail)).not.toContain('value');
    });
});
