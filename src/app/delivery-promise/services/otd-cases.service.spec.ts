import { describe, expect, it, vi } from 'vitest';
import { OtdCaseOutcome } from '../domain/otd-series.js';
import type { OtdCaseRow } from '../repositories/otd-cases.repository.js';
import { OtdCasesService } from './otd-cases.service.js';

const NOW = new Date('2026-11-20T15:00:00Z');
const RANGE = { from: '2026-11-01', to: '2026-11-30' };

const caseRow = (overrides: Partial<OtdCaseRow> = {}): OtdCaseRow => ({
    dispatchId: 10,
    trackingCode: 'DSP-2026-00010',
    outcome: OtdCaseOutcome.LATE,
    status: 'delivered',
    shift: 'morning',
    closedAt: new Date('2026-11-10T15:30:00Z'),
    minutesOverdue: 30,
    zoneId: 3,
    zoneName: 'Zona Sur',
    serviceLevelId: 1,
    serviceLevelName: 'standard',
    windowStart: new Date('2026-11-10T13:00:00Z'),
    windowEnd: new Date('2026-11-10T15:00:00Z'),
    source: 'approval',
    requestedBy: null,
    promiseCount: 2,
    replacedAfterExpiry: true,
    reconstructed: false,
    cancelledAt: null,
    cancellationSource: null,
    cancellationRequestedBy: null,
    ...overrides,
});

function service(rows: OtdCaseRow[] = [], total = rows.length) {
    const repository = { count: vi.fn().mockResolvedValue(total), page: vi.fn().mockResolvedValue(rows) };
    return { service: new OtdCasesService(repository as never), repository };
}

describe('OtdCasesService.getCases', () => {
    it('answers each case with the promise that was measured, so the figure can be audited', async () => {
        const { service: svc } = service([caseRow()]);
        const result = await svc.getCases(RANGE, undefined, 1, 20, NOW);
        expect(result.data[0]).toEqual({
            dispatchId: 10,
            trackingCode: 'DSP-2026-00010',
            outcome: 'late',
            status: 'delivered',
            promise: {
                windowStart: '2026-11-10T13:00:00.000Z',
                windowEnd: '2026-11-10T15:00:00.000Z',
                source: 'approval',
                requestedBy: null,
                promiseCount: 2,
                replacedAfterExpiry: true,
                reconstructed: false,
            },
            shift: 'morning',
            closedAt: '2026-11-10T15:30:00.000Z',
            minutesOverdue: 30,
            zoneId: 3,
            zoneName: 'Zona Sur',
            serviceLevelId: 1,
            serviceLevelName: 'standard',
            cancellation: null,
        });
    });

    it('documents the cancellation of a case: when, by which operation and who asked', async () => {
        const { service: svc } = service([
            caseRow({ outcome: OtdCaseOutcome.EXCLUDED_BY_CANCELLATION, status: 'cancelled', cancelledAt: new Date('2026-11-10T12:00:00Z'), cancellationSource: 'order_cancellation' }),
        ]);
        const result = await svc.getCases(RANGE, OtdCaseOutcome.EXCLUDED_BY_CANCELLATION, 1, 20, NOW);
        expect(result.data[0].cancellation).toEqual({ cancelledAt: '2026-11-10T12:00:00.000Z', source: 'order_cancellation', requestedBy: null });
    });

    it('keeps an open case open: no closing time and the minutes past its promise', async () => {
        const { service: svc } = service([caseRow({ outcome: OtdCaseOutcome.OPEN_OVERDUE, status: 'assigned', closedAt: null, minutesOverdue: 95 })]);
        const result = await svc.getCases(RANGE, OtdCaseOutcome.OPEN_OVERDUE, 1, 20, NOW);
        expect(result.data[0]).toMatchObject({ outcome: 'open_overdue', closedAt: null, minutesOverdue: 95 });
        expect(result.outcome).toBe('open_overdue');
    });

    it('pages: the offset follows the page and the page count follows the total', async () => {
        const { service: svc, repository } = service([caseRow()], 45);
        const result = await svc.getCases(RANGE, undefined, 3, 20, NOW);
        expect(repository.page).toHaveBeenCalledWith(RANGE, NOW, null, 20, 40);
        expect(result.meta).toEqual({ page: 3, limit: 20, pages: 3, total: 45 });
    });

    it('has no pages when there are no cases, and a page past the end is empty, not an error', async () => {
        const { service: svc } = service([], 0);
        const result = await svc.getCases(RANGE, undefined, 1, 20, NOW);
        expect(result).toMatchObject({ data: [], meta: { page: 1, pages: 0, total: 0 } });
    });

    it('never returns more than the maximum page size, whatever was asked', async () => {
        const { service: svc, repository } = service();
        await svc.getCases(RANGE, undefined, 1, 5_000, NOW);
        expect(repository.page).toHaveBeenCalledWith(RANGE, NOW, null, 100, 0);
    });

    it('carries the rule version, the as-of mark, the time zone and the filters', async () => {
        const { service: svc } = service();
        const result = await svc.getCases({ ...RANGE, zoneId: 3 }, undefined, 1, 20, NOW);
        expect(result).toMatchObject({ ruleVersion: 'otd-promise-v1', dateBasis: 'promise_window_end', timeZone: 'America/La_Paz', asOf: NOW.toISOString(), outcome: null, filters: { zoneId: 3, serviceLevelId: null, status: null } });
    });

    it('rejects an invalid range without touching the database', async () => {
        const { service: svc, repository } = service();
        await expect(svc.getCases({ from: '2026-11-30', to: '2026-11-01' }, undefined, 1, 20, NOW)).rejects.toMatchObject({ response: { error: 'INVALID_DATE_RANGE' } });
        expect(repository.count).not.toHaveBeenCalled();
        expect(repository.page).not.toHaveBeenCalled();
    });
});
