import { describe, expect, it, vi } from 'vitest';
import { RMA_RECEIPT_KPI_CODE, RmaReceiptKpiService } from './rma-receipt-kpi.service.js';
import type { RmaCycleRow } from '../repositories/rma-receipt-kpi.repository.js';

const NOW = new Date('2026-11-30T12:00:00Z');
const DAY = 86_400_000;
const base = new Date('2026-11-10T12:00:00Z');
const row = (rmaId: string, days: number | null, overrides: Partial<RmaCycleRow> = {}): RmaCycleRow => ({
    rmaId, pickupDispatchId: 1, pickupStatus: 'scheduled', approvedAt: base, pickedUpAt: null, receiptId: days === null ? null : `R-${rmaId}`,
    receivedAt: days === null ? null : new Date(base.getTime() + days * DAY), receivedResult: days === null ? null : 'complete',
    receivedStatus: days === null ? null : 'applied', receiptCorrected: false, crmCaseId: 'CRM', cancelledAt: null, cancellationSource: null, ...overrides,
});

const build = (rows: RmaCycleRow[]) => {
    const repository = { findCycles: vi.fn().mockResolvedValue(rows) };
    const rules = { evaluate: vi.fn().mockResolvedValue({ status: 'warning', ruleVersionId: 7 }) };
    return { service: new RmaReceiptKpiService(repository as never, rules as never), repository, rules };
};
const params = { from: '2026-11-01', to: '2026-11-30', page: 1, limit: 10 };

describe('RmaReceiptKpiService', () => {
    it('returns the median with its sample and always the open, failed and cancelled ones', async () => {
        const { service, rules } = build([row('A', 2), row('B', 4), row('C', 6), row('D', 10), row('E', null)]);
        const report = await service.getReport(params, NOW);
        expect(report).toMatchObject({
            kpiCode: 'rma_receipt_median_days', value: 5, n: 4, unavailableReason: null, receivedCount: 4, ruleVersionId: 7, filtered: false,
            open: { count: 1, oldestAgeDays: 20 }, failed: { count: 0 }, cancelled: { count: 0 },
        });
        expect(rules.evaluate).toHaveBeenCalledWith(RMA_RECEIPT_KPI_CODE, { date: '2026-11-30', value: 5, sample: 4, unavailableReason: undefined });
        expect(report.meta).toEqual({ page: 1, limit: 10, total: 5, pages: 1 });
    });

    it('N/D when nothing was received, with the unresolved ones still shown', async () => {
        const { service, rules } = build([row('A', null), row('B', null, { pickupStatus: 'incident' })]);
        const report = await service.getReport(params, NOW);
        expect(report).toMatchObject({ value: null, n: 0, unavailableReason: 'no_received_cases', open: { count: 1 }, failed: { count: 1 } });
        expect(rules.evaluate).toHaveBeenCalledWith(RMA_RECEIPT_KPI_CODE, expect.objectContaining({ value: undefined, unavailableReason: 'no_received_cases' }));
    });

    it('does not judge a filtered cohort against the rule', async () => {
        const { service, rules } = build([row('A', 2)]);
        const report = await service.getReport({ ...params, warehouseId: 2 }, NOW);
        expect(rules.evaluate).not.toHaveBeenCalled();
        expect(report).toMatchObject({ filtered: true, evaluation: null, ruleVersionId: null });
    });

    it('serializes the dates of the detail and keeps a missing CRM case as null', async () => {
        const { service } = build([row('A', 3, { crmCaseId: null })]);
        const [item] = (await service.getReport(params, NOW)).data;
        expect(item).toMatchObject({ rmaId: 'A', category: 'received', days: 3, crmCaseId: null, approvedAt: base.toISOString(), cancelledAt: null });
    });

    it('rejects an inverted range before reading anything', async () => {
        const { service, repository } = build([]);
        await expect(service.getReport({ ...params, from: '2026-12-01', to: '2026-11-01' }, NOW)).rejects.toBeDefined();
        expect(repository.findCycles).not.toHaveBeenCalled();
    });
});
