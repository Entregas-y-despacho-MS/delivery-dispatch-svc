import { describe, expect, it, vi } from 'vitest';
import { OtdDimension, OtdGranularity } from '../domain/otd-series.js';
import { BREAKDOWN_SQL, OtdSeriesRepository, TREND_SQL, UNMEASURABLE_COUNT_SQL } from './otd-series.repository.js';

const NOW = new Date('2026-11-20T15:00:00Z');
const FILTERS = { from: '2026-11-01', to: '2026-11-30', zoneId: 3 };
const PARAMS = ['2026-11-01', '2026-11-30', 3, null, null, NOW];

function repositoryAnswering(rows: unknown[]) {
    const query = vi.fn().mockResolvedValue(rows);
    return { repository: new OtdSeriesRepository({ query } as never), query };
}

describe('OtdSeriesRepository', () => {
    it('sends the common parameters of the cohort to every query', async () => {
        const { repository, query } = repositoryAnswering([]);
        await repository.trend(FILTERS, NOW, OtdGranularity.WEEK);
        await repository.breakdown(FILTERS, NOW, OtdDimension.ZONE);
        await repository.countUnmeasurable(FILTERS, NOW);
        expect(query).toHaveBeenNthCalledWith(1, TREND_SQL(OtdGranularity.WEEK), PARAMS);
        expect(query).toHaveBeenNthCalledWith(2, BREAKDOWN_SQL(OtdDimension.ZONE), PARAMS);
        expect(query).toHaveBeenNthCalledWith(3, UNMEASURABLE_COUNT_SQL, PARAMS);
    });

    it('maps the counts of each group', async () => {
        const { repository } = repositoryAnswering([
            { group_key: '3', group_label: 'Zona Sur', on_time: 5, late: 1, open_overdue: 2, closed_undelivered: 3, excluded_by_cancellation: 4 },
            { group_key: null, group_label: null, on_time: 0, late: 0, open_overdue: 1, closed_undelivered: 0, excluded_by_cancellation: 0 },
        ]);
        expect(await repository.breakdown(FILTERS, NOW, OtdDimension.ZONE)).toEqual([
            { key: '3', label: 'Zona Sur', onTime: 5, late: 1, openOverdue: 2, closedUndelivered: 3, excludedByCancellation: 4 },
            { key: null, label: null, onTime: 0, late: 0, openOverdue: 1, closedUndelivered: 0, excludedByCancellation: 0 },
        ]);
    });

    it('answers zero deliveries with no history when the query returns no row', async () => {
        const { repository } = repositoryAnswering([]);
        expect(await repository.countUnmeasurable(FILTERS, NOW)).toBe(0);
    });
});

describe('SQL of the series', () => {
    it('groups the same classified cohort the report counts, with no query of its own for the rule', () => {
        for (const sql of [TREND_SQL(OtdGranularity.DAY), BREAKDOWN_SQL(OtdDimension.SHIFT)]) {
            expect(sql).toContain('FROM dispatch_measured_promises mp');
            expect(sql).toContain('FROM classified c');
        }
    });

    it('places each promise on the Bolivia day or week it expired in, not the UTC one', () => {
        expect(TREND_SQL(OtdGranularity.DAY)).toContain("date_trunc('day', c.window_end AT TIME ZONE 'America/La_Paz')");
        expect(TREND_SQL(OtdGranularity.WEEK)).toContain("date_trunc('week', c.window_end AT TIME ZONE 'America/La_Paz')");
    });

    it('joins the catalog for the name of a zone or a service level, and keeps the deliveries without one', () => {
        expect(BREAKDOWN_SQL(OtdDimension.ZONE)).toContain('LEFT JOIN delivery_zones z ON z.delivery_zone_id = c.zone_id');
        expect(BREAKDOWN_SQL(OtdDimension.SERVICE_LEVEL)).toContain('LEFT JOIN service_levels sl ON sl.service_level_id = c.service_level_id');
    });

    it('splits by the shift the cohort already derives from the Bolivia hour', () => {
        expect(BREAKDOWN_SQL(OtdDimension.SHIFT)).toContain('c.shift AS group_key');
    });

    it('counts the five classes in every group', () => {
        for (const outcome of ['on_time', 'late', 'open_overdue', 'closed_undelivered', 'excluded']) {
            expect(TREND_SQL(OtdGranularity.DAY)).toContain(`c.outcome = '${outcome}'`);
        }
    });
});
