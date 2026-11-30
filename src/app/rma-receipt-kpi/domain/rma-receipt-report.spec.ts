import { describe, expect, it } from 'vitest';
import type { RmaCycleRow } from '../repositories/rma-receipt-kpi.repository.js';
import { RmaCycleCategory as C } from './rma-cycle.js';
import { buildRmaReceiptReport } from './rma-receipt-report.js';

const NOW = new Date('2026-11-30T12:00:00Z');
const DAY = 86_400_000;
const base = new Date('2026-11-10T12:00:00Z');
const plus = (days: number) => new Date(base.getTime() + days * DAY);

const row = (rmaId: string, overrides: Partial<RmaCycleRow> = {}): RmaCycleRow => ({
    rmaId, pickupDispatchId: 1, pickupStatus: 'scheduled', approvedAt: base, pickedUpAt: null, receiptId: null, receivedAt: null,
    receivedResult: null, receivedStatus: null, receiptCorrected: false, crmCaseId: 'CRM-1', cancelledAt: null, cancellationSource: null, ...overrides,
});
const received = (rmaId: string, days: number, overrides: Partial<RmaCycleRow> = {}) =>
    row(rmaId, { receivedAt: plus(days), receivedResult: 'complete', receivedStatus: 'applied', ...overrides });

const options = { page: 1, limit: 20 };

describe('buildRmaReceiptReport', () => {
    it('median of the received only; the unresolved ones are reported beside it with quantity and age', () => {
        const report = buildRmaReceiptReport([
            received('A', 2), received('B', 4), received('C', 9),
            row('D'), row('E', { pickupStatus: 'incident' }), row('F', { cancelledAt: plus(3), cancellationSource: 'inventory' }),
        ], NOW, options);
        expect(report.metrics).toMatchObject({ medianDays: 4, n: 3, unavailableReason: null });
        expect(report.metrics.open).toMatchObject({ count: 1, oldestAgeDays: 20 });
        expect(report.metrics.failed).toMatchObject({ count: 1, oldestAgeDays: 20 });
        expect(report.metrics.cancelled).toMatchObject({ count: 1, oldestAgeDays: 3 });
    });

    it('even count: the mean of the two middle ones', () => {
        const report = buildRmaReceiptReport([received('A', 2), received('B', 4), received('C', 6), received('D', 10)], NOW, options);
        expect(report.metrics.medianDays).toBe(5);
    });

    it('the receipt is the warehouse one: an RMA the driver already picked up but not received stays open', () => {
        const report = buildRmaReceiptReport([row('A', { pickedUpAt: plus(1), pickupStatus: 'picked_up_in_transit' })], NOW, options);
        expect(report.metrics).toMatchObject({ medianDays: null, unavailableReason: 'no_received_cases' });
        expect(report.metrics.open.count).toBe(1);
    });

    it('a received RMA without CRM correlation is measured and reported; one without approval is N/D apart', () => {
        const report = buildRmaReceiptReport([received('A', 3, { crmCaseId: null }), received('B', 5, { approvedAt: null })], NOW, options);
        expect(report.metrics).toMatchObject({ medianDays: 3, n: 1, withoutCrmCorrelationCount: 1, receivedWithoutApprovalCount: 1 });
        expect(report.detail.items.find((i) => i.rmaId === 'B')).toMatchObject({ category: C.RECEIVED_WITHOUT_APPROVAL, days: null });
    });

    it('lists the stuck cases first, oldest first, and the filter only shapes the detail', () => {
        const rows = [received('A', 2), row('B', { approvedAt: plus(5) }), row('C'), row('D', { pickupStatus: 'not_delivered' })];
        const all = buildRmaReceiptReport(rows, NOW, options);
        expect(all.detail.items.map((i) => i.rmaId)).toEqual(['D', 'C', 'B', 'A']);
        const open = buildRmaReceiptReport(rows, NOW, { ...options, category: C.OPEN });
        expect(open.detail.total).toBe(2);
        expect(open.metrics).toEqual(all.metrics);
    });

    it('an empty period is N/D with its cause', () => {
        expect(buildRmaReceiptReport([], NOW, options).metrics).toMatchObject({ medianDays: null, unavailableReason: 'empty_cohort' });
    });
});
