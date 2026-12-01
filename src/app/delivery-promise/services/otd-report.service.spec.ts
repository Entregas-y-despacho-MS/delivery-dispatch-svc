import { describe, expect, it, vi } from 'vitest';
import { FirstAttemptResult, buildFirstAttempt, tallyFirstAttempts } from '../domain/first-attempt.js';
import { emptyPromiseOtdCounts, type PromiseOtdCounts } from '../domain/promise-otd-rule.js';
import { OTD_KPI_CODE, OtdReportService } from './otd-report.service.js';

const NOW = new Date('2026-11-20T15:00:00Z');
const COUNTS = { eligible: 10, onTime: 8, invalidWindow: 1, excludedCancellations: 2, unreconstructableCancellations: 0, rescheduledPromise: 3 };
const PROMISE_COUNTS = { ...emptyPromiseOtdCounts(), onTime: 8, late: 1, openOverdue: 1, excludedByCancellation: 2, replacedAfterExpiry: 3 };

const FIRST_ATTEMPT = buildFirstAttempt(tallyFirstAttempts([FirstAttemptResult.ON_TIME, FirstAttemptResult.FAILED]), { from: new Date('2026-10-01T00:00:00Z'), complete: true });

function service(counts = COUNTS, promiseCounts: PromiseOtdCounts = PROMISE_COUNTS) {
    const repository = { countPromiseCohort: vi.fn().mockResolvedValue(promiseCounts), countDeliveredAt: vi.fn().mockResolvedValue(counts) };
    const firstAttempts = { getFirstAttempt: vi.fn().mockResolvedValue(FIRST_ATTEMPT) };
    const rules = { evaluate: vi.fn().mockImplementation(async (code: string, params: Record<string, unknown>) => ({ code, status: 'on_target', ruleVersionId: 7, ...params })) };
    return { service: new OtdReportService(repository as never, firstAttempts as never, rules as never), repository, firstAttempts, rules };
}

describe('OtdReportService.getPromiseOtd', () => {
    it('answers the rate with its basis, rule version, cut, filters, classes and the first attempt', async () => {
        const { service: svc } = service();
        const report = await svc.getPromiseOtd({ from: '2026-11-01', to: '2026-11-30', zoneId: 3 }, NOW);
        expect(report).toMatchObject({
            from: '2026-11-01',
            to: '2026-11-30',
            basis: 'promise',
            ruleVersion: 'otd-promise-v1',
            dateBasis: 'promise_window_end',
            timeZone: 'America/La_Paz',
            asOf: '2026-11-20T15:00:00.000Z',
            filters: { zoneId: 3, serviceLevelId: null, status: null },
            nd: null,
            promise: { breakdown: { onTime: 8, late: 1, openOverdue: 1, closedUndelivered: 0 }, replacedAfterExpiryCount: 3, unmeasurableCount: 0 },
            metrics: { numerator: 8, denominator: 10, n: 10, percentage: 80 },
            firstAttempt: FIRST_ATTEMPT,
            empty: false,
        });
        expect(report.metrics.excludedCancellations).toEqual({ count: 2, reason: 'cancelled_before_promise_expired' });
    });

    it('says N/D with its cause (no rate, empty) when the filters leave nothing', async () => {
        const { service: svc } = service(COUNTS, emptyPromiseOtdCounts());
        const report = await svc.getPromiseOtd({ from: '2026-11-01', to: '2026-11-30' }, NOW);
        expect(report.metrics.percentage).toBeNull();
        expect(report.nd).toEqual({ reason: 'no_valid_cohort' });
        expect(report.empty).toBe(true);
    });

    it('is N/D when deliveries of the range have no promise history, and says how many', async () => {
        const { service: svc } = service(COUNTS, { ...PROMISE_COUNTS, unmeasurable: 4 });
        const report = await svc.getPromiseOtd({ from: '2026-11-01', to: '2026-11-30' }, NOW);
        expect(report.metrics.percentage).toBeNull();
        expect(report.nd).toEqual({ reason: 'history_coverage_incomplete' });
        expect(report.promise?.unmeasurableCount).toBe(4);
    });

    it('rejects an invalid range without touching the database', async () => {
        const { service: svc, repository } = service();
        await expect(svc.getPromiseOtd({ from: '2026-11-30', to: '2026-11-01' }, NOW)).rejects.toMatchObject({ response: { error: 'INVALID_DATE_RANGE' } });
        await expect(svc.getPromiseOtd({ from: '2025-01-01', to: '2026-11-01' }, NOW)).rejects.toMatchObject({ response: { error: 'DATE_RANGE_TOO_LARGE' } });
        expect(repository.countPromiseCohort).not.toHaveBeenCalled();
    });
});

describe('OtdReportService first attempt', () => {
    it('measures the first attempt with the same filters for both bases', async () => {
        const { service: svc, firstAttempts } = service();
        const filters = { from: '2026-11-01', to: '2026-11-30', zoneId: 3 };
        expect((await svc.getPromiseOtd(filters, NOW)).firstAttempt).toBe(FIRST_ATTEMPT);
        expect((await svc.getDeliveredAtOtd(filters, NOW)).firstAttempt).toBe(FIRST_ATTEMPT);
        expect(firstAttempts.getFirstAttempt).toHaveBeenCalledTimes(2);
        expect(firstAttempts.getFirstAttempt).toHaveBeenCalledWith(filters);
    });

    it('does not read the attempts for an invalid range', async () => {
        const { service: svc, firstAttempts } = service();
        await expect(svc.getPromiseOtd({ from: '2026-11-30', to: '2026-11-01' }, NOW)).rejects.toBeDefined();
        expect(firstAttempts.getFirstAttempt).not.toHaveBeenCalled();
    });
});

describe('OtdReportService.getDeliveredAtOtd / getOtd', () => {
    it('answers the historic punctuality labelled with its own basis, date and exclusion reason', async () => {
        const { service: svc, repository } = service();
        const report = await svc.getDeliveredAtOtd({ from: '2026-11-01', to: '2026-11-30' }, NOW);
        expect(report).toMatchObject({ basis: 'deliveredAt', dateBasis: 'closed_at', metrics: { numerator: 8, denominator: 10 } });
        expect(report.metrics.excludedCancellations.reason).toBe('cancelled_not_a_completed_delivery');
        expect(repository.countDeliveredAt).toHaveBeenCalledTimes(1);
        expect(repository.countPromiseCohort).not.toHaveBeenCalled();
    });

    it('chooses the query by basis, the cohort of promise by default', async () => {
        const { service: svc, repository } = service();
        const filters = { from: '2026-11-01', to: '2026-11-30' };
        expect((await svc.getOtd(filters, undefined, NOW)).basis).toBe('promise');
        expect((await svc.getOtd(filters, 'deliveredAt' as never, NOW)).basis).toBe('deliveredAt');
        expect(repository.countPromiseCohort).toHaveBeenCalledTimes(1);
        expect(repository.countDeliveredAt).toHaveBeenCalledTimes(1);
    });

    it('rejects an invalid range without touching the database', async () => {
        const { service: svc, repository } = service();
        await expect(svc.getDeliveredAtOtd({ from: '2026-11-30', to: '2026-11-01' }, NOW)).rejects.toMatchObject({ response: { error: 'INVALID_DATE_RANGE' } });
        expect(repository.countDeliveredAt).not.toHaveBeenCalled();
    });
});

describe('OtdReportService: status against the rule in force (ST-388.2 c)', () => {
    it('judges the OTD by cohort with its value and sample, on the last day of a closed period', async () => {
        const { service: svc, rules } = service();

        const report = await svc.getPromiseOtd({ from: '2026-11-01', to: '2026-11-10', zoneId: 3 }, NOW);

        expect(rules.evaluate).toHaveBeenCalledWith(OTD_KPI_CODE, { date: '2026-11-10', zoneId: 3, value: 80, sample: 10, unavailableReason: undefined });
        expect(report).toMatchObject({ kpiCode: 'delivery_promise_compliance', filtered: false, ruleVersionId: 7, evaluation: { status: 'on_target', ruleVersionId: 7 } });
    });

    it('judges a running period on today in Bolivia, never on a day that has not happened', async () => {
        const { service: svc, rules } = service();

        await svc.getPromiseOtd({ from: '2026-11-01', to: '2026-11-30' }, NOW);

        expect(rules.evaluate).toHaveBeenCalledWith(OTD_KPI_CODE, expect.objectContaining({ date: '2026-11-20' }));
    });

    it('a history that cannot be rebuilt is N/D with its cause, not a verdict on a made-up figure', async () => {
        const { service: svc, rules } = service(COUNTS, { ...PROMISE_COUNTS, unmeasurable: 4 });

        await svc.getPromiseOtd({ from: '2026-11-01', to: '2026-11-10' }, NOW);

        expect(rules.evaluate).toHaveBeenCalledWith(OTD_KPI_CODE, expect.objectContaining({ value: undefined, unavailableReason: 'history_coverage_incomplete' }));
    });

    it('an empty cohort is "no cases" (Sin datos), not an N/D cause', async () => {
        const { service: svc, rules } = service(COUNTS, emptyPromiseOtdCounts());

        await svc.getPromiseOtd({ from: '2026-11-01', to: '2026-11-10' }, NOW);

        expect(rules.evaluate).toHaveBeenCalledWith(OTD_KPI_CODE, expect.objectContaining({ value: undefined, sample: 0, unavailableReason: undefined }));
    });

    it.each([[{ serviceLevelId: 2 }], [{ status: 'delivered' }], [{ serviceLevelId: 2, status: 'delivered' }]])(
        'a cut by %j is shown and not judged: it is not the indicator', async (cut) => {
            const { service: svc, rules } = service();

            const report = await svc.getPromiseOtd({ from: '2026-11-01', to: '2026-11-10', ...cut }, NOW);

            expect(rules.evaluate).not.toHaveBeenCalled();
            expect(report).toMatchObject({ kpiCode: 'delivery_promise_compliance', filtered: true, evaluation: null, ruleVersionId: null });
        },
    );

    it('a zone filter is not a cut: it asks for the rule of that zone', async () => {
        const { service: svc, rules } = service();

        const report = await svc.getPromiseOtd({ from: '2026-11-01', to: '2026-11-10', zoneId: 5 }, NOW);

        expect(rules.evaluate).toHaveBeenCalledWith(OTD_KPI_CODE, expect.objectContaining({ zoneId: 5 }));
        expect(report.filtered).toBe(false);
    });

    it('with no rule in force the report still answers, with the status the rules service gives (Informativo)', async () => {
        const { service: svc, rules } = service();
        rules.evaluate.mockResolvedValueOnce({ code: OTD_KPI_CODE, status: 'informative', ruleVersionId: null });

        const report = await svc.getPromiseOtd({ from: '2026-11-01', to: '2026-11-10' }, NOW);

        expect(report).toMatchObject({ evaluation: { status: 'informative' }, ruleVersionId: null });
    });

    it('the historic punctuality of ES-54 is another rate: no indicator, no rule, no verdict', async () => {
        const { service: svc, rules } = service();

        const report = await svc.getDeliveredAtOtd({ from: '2026-11-01', to: '2026-11-10' }, NOW);

        expect(rules.evaluate).not.toHaveBeenCalled();
        expect(report).toMatchObject({ kpiCode: null, filtered: false, evaluation: null, ruleVersionId: null });
    });
});
