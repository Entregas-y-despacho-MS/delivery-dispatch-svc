import { describe, expect, it } from 'vitest';
import { rescheduleRateKpi, summarizeReschedules } from './reschedule-quality.js';

describe('summarizeReschedules', () => {
    it('counts unique dispatches, shows the events apart and ignores route reassignments', () => {
        const quality = summarizeReschedules([
            { dispatchId: 1, windowChanged: true }, { dispatchId: 1, windowChanged: true },
            { dispatchId: 2, windowChanged: false }, { dispatchId: 3, windowChanged: true },
        ]);
        expect(quality).toEqual({ rescheduledDispatchCount: 2, rescheduleEventCount: 3, reassignmentOnlyCount: 1 });
    });

    it('the events never raise the denominator: 2 of 8 eligible dispatches = 25', () => {
        const quality = summarizeReschedules([{ dispatchId: 1, windowChanged: true }, { dispatchId: 1, windowChanged: true }, { dispatchId: 2, windowChanged: true }]);
        const kpi = rescheduleRateKpi(quality, 8);
        expect([kpi.numerator, kpi.denominator, kpi.value]).toEqual([2, 8, 25]);
    });

    it('is Sin datos with no eligible dispatch', () => {
        expect(rescheduleRateKpi(summarizeReschedules([]), 0)).toMatchObject({ available: true, value: null });
    });
});
