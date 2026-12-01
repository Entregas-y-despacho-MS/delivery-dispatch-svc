import { describe, expect, it, vi } from 'vitest';
import { OtdDimension, OtdGranularity } from '../domain/otd-series.js';
import type { GroupRow } from '../repositories/otd-series.repository.js';
import { OtdSeriesService } from './otd-series.service.js';

const NOW = new Date('2026-11-12T15:00:00Z'); // Thursday the 12th in Bolivia
const RANGE = { from: '2026-11-09', to: '2026-11-30' };

const row = (key: string | null, overrides: Partial<GroupRow> = {}): GroupRow => ({
    key,
    label: key,
    onTime: 0,
    late: 0,
    openOverdue: 0,
    closedUndelivered: 0,
    excludedByCancellation: 0,
    ...overrides,
});

function service(rows: GroupRow[], unmeasurable = 0) {
    const repository = {
        trend: vi.fn().mockResolvedValue(rows),
        breakdown: vi.fn().mockResolvedValue(rows),
        countUnmeasurable: vi.fn().mockResolvedValue(unmeasurable),
    };
    return { service: new OtdSeriesService(repository as never), repository };
}

describe('OtdSeriesService.getTrend', () => {
    it('lists every day up to today, with the days with nothing to measure as N/D points', async () => {
        const { service: svc } = service([row('2026-11-09', { onTime: 3, late: 1 }), row('2026-11-11', { onTime: 1, openOverdue: 1 })]);
        const trend = await svc.getTrend(RANGE, OtdGranularity.DAY, NOW);
        expect(trend.points.map((p) => p.period)).toEqual(['2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12']);
        expect(trend.points[0]).toMatchObject({ onTime: 3, late: 1, denominator: 4, percentage: 75, nd: null });
        expect(trend.points[1]).toMatchObject({ denominator: 0, percentage: null, nd: { reason: 'no_valid_cohort' } });
        expect(trend.points[2]).toMatchObject({ denominator: 2, percentage: 50 });
    });

    it('has a total that is the figure of the whole range: the points add up to it', async () => {
        const { service: svc } = service([row('2026-11-09', { onTime: 3, late: 1 }), row('2026-11-11', { onTime: 1, openOverdue: 1, excludedByCancellation: 2 })]);
        const trend = await svc.getTrend(RANGE, OtdGranularity.DAY, NOW);
        expect(trend.total).toMatchObject({ onTime: 4, late: 1, openOverdue: 1, excludedCancellations: 2, denominator: 6, percentage: 66.7 });
        expect(trend.nd).toBeNull();
        expect(trend.empty).toBe(false);
    });

    it('groups by week, named by their Monday', async () => {
        const { service: svc, repository } = service([row('2026-11-09', { onTime: 2 })]);
        const trend = await svc.getTrend({ from: '2026-11-04', to: '2026-11-30' }, OtdGranularity.WEEK, NOW);
        expect(repository.trend).toHaveBeenCalledWith({ from: '2026-11-04', to: '2026-11-30' }, NOW, 'week');
        expect(trend.points.map((p) => p.period)).toEqual(['2026-11-02', '2026-11-09']);
        expect(trend.granularity).toBe('week');
    });

    it('makes every point N/D, figures still shown, when the range has deliveries with no history', async () => {
        const { service: svc } = service([row('2026-11-09', { onTime: 3, late: 1 })], 2);
        const trend = await svc.getTrend(RANGE, OtdGranularity.DAY, NOW);
        expect(trend.unmeasurableCount).toBe(2);
        expect(trend.nd).toEqual({ reason: 'history_coverage_incomplete' });
        expect(trend.points[0]).toMatchObject({ onTime: 3, denominator: 4, percentage: null, nd: { reason: 'history_coverage_incomplete' } });
    });

    it('says «Sin datos» when nothing is left to measure, exclude or flag', async () => {
        const { service: svc } = service([]);
        const trend = await svc.getTrend(RANGE, OtdGranularity.DAY, NOW);
        expect(trend.empty).toBe(true);
        expect(trend.nd).toEqual({ reason: 'no_valid_cohort' });
        expect(trend.total.percentage).toBeNull();
    });

    it('carries the rule version, the as-of mark, the time zone and the filters', async () => {
        const { service: svc } = service([]);
        const trend = await svc.getTrend({ ...RANGE, zoneId: 3 }, undefined, NOW);
        expect(trend).toMatchObject({ ruleVersion: 'otd-promise-v1', dateBasis: 'promise_window_end', timeZone: 'America/La_Paz', asOf: NOW.toISOString(), granularity: 'day', filters: { zoneId: 3, serviceLevelId: null, status: null } });
    });

    it('rejects an invalid range without touching the database', async () => {
        const { service: svc, repository } = service([]);
        await expect(svc.getTrend({ from: '2026-11-30', to: '2026-11-01' }, OtdGranularity.DAY, NOW)).rejects.toMatchObject({ response: { error: 'INVALID_DATE_RANGE' } });
        expect(repository.trend).not.toHaveBeenCalled();
    });
});

describe('OtdSeriesService.getBreakdown', () => {
    it('gives each group its own rate and a total the rows add up to', async () => {
        const { service: svc } = service([row('1', { label: 'Zona Sur', onTime: 8, late: 2 }), row('2', { label: 'Zona Norte', onTime: 1, openOverdue: 1 })]);
        const report = await svc.getBreakdown(RANGE, OtdDimension.ZONE, NOW);
        expect(report.rows).toMatchObject([
            { key: '1', label: 'Zona Sur', denominator: 10, percentage: 80 },
            { key: '2', label: 'Zona Norte', denominator: 2, percentage: 50 },
        ]);
        expect(report.total).toMatchObject({ onTime: 9, denominator: 12, percentage: 75 });
        expect(report.by).toBe('zone');
    });

    it('keeps the deliveries with no zone as a row with a null key', async () => {
        const { service: svc } = service([row('1', { label: 'Zona Sur', onTime: 1 }), row(null, { label: null, late: 1 })]);
        const report = await svc.getBreakdown(RANGE, OtdDimension.ZONE, NOW);
        expect(report.rows[1]).toMatchObject({ key: null, label: null, denominator: 1, percentage: 0 });
    });

    it('shows the morning before the afternoon, whatever order PostgreSQL answered in', async () => {
        const { service: svc } = service([row('afternoon', { onTime: 1 }), row('morning', { onTime: 2 })]);
        const report = await svc.getBreakdown(RANGE, OtdDimension.SHIFT, NOW);
        expect(report.rows.map((r) => r.key)).toEqual(['morning', 'afternoon']);
    });

    it('is N/D in every row when the range has deliveries with no history', async () => {
        const { service: svc } = service([row('morning', { onTime: 2 })], 1);
        const report = await svc.getBreakdown(RANGE, OtdDimension.SHIFT, NOW);
        expect(report.rows[0]).toMatchObject({ onTime: 2, percentage: null, nd: { reason: 'history_coverage_incomplete' } });
        expect(report.nd).toEqual({ reason: 'history_coverage_incomplete' });
    });

    it('has no rows and says «Sin datos» when nothing matches', async () => {
        const { service: svc } = service([]);
        const report = await svc.getBreakdown(RANGE, OtdDimension.SERVICE_LEVEL, NOW);
        expect(report).toMatchObject({ rows: [], empty: true, nd: { reason: 'no_valid_cohort' } });
    });

    it('asks the repository for the dimension requested', async () => {
        const { service: svc, repository } = service([]);
        await svc.getBreakdown(RANGE, OtdDimension.DATE, NOW);
        expect(repository.breakdown).toHaveBeenCalledWith(RANGE, NOW, 'date');
    });
});
