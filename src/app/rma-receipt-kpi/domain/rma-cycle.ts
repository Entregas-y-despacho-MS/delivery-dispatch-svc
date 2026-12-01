/**
 * ST-387.2 (ES-387, KPI 7) — median days between Inventory's approval (`approvedAt`) and the physical receipt in the warehouse
 * (`receivedAt`) of the RMA that were received, always shown with the open, failed and cancelled ones. The repository returns the raw
 * facts of each RMA (`rma_return_cycles`) and this is the only place that decides what they mean. It knows nothing of the appointment clock.
 */
export enum RmaCycleCategory {
    /** Approved and physically received, with consistent dates: the only ones the median reads. */
    RECEIVED = 'received',
    /** Received but Inventory's approval is missing: no clock to measure, N/D for this case. */
    RECEIVED_WITHOUT_APPROVAL = 'receivedWithoutApproval',
    /** Received before it was approved: inconsistent facts, left out of the median and reported. */
    INCONSISTENT_DATES = 'inconsistentDates',
    /** Not received, not cancelled, not failed. */
    OPEN = 'open',
    /** Not received and the pickup failed (`incident`, `not_delivered`). */
    FAILED = 'failed',
    /** Not received and the RMA or its pickup was cancelled. */
    CANCELLED = 'cancelled',
}

/** The cases that did not reach the warehouse, each shown with its quantity and age. */
export const UNRESOLVED_CATEGORIES: readonly RmaCycleCategory[] = [RmaCycleCategory.OPEN, RmaCycleCategory.FAILED, RmaCycleCategory.CANCELLED];

const FAILED_STATUSES: readonly string[] = ['incident', 'not_delivered'];
const DAY_MS = 86_400_000;

export interface RmaCycleFacts {
    pickupStatus: string | null;
    approvedAt: Date | null;
    /** First physical receipt of the warehouse, as first reported. The driver's arrival is never used. */
    receivedAt: Date | null;
    cancelledAt: Date | null;
    /** `null` means the RMA came without a complaint or without correlation. */
    crmCaseId: string | null;
}

export function classifyRmaCycle(facts: RmaCycleFacts): RmaCycleCategory {
    if (facts.receivedAt !== null) {
        if (facts.approvedAt === null) return RmaCycleCategory.RECEIVED_WITHOUT_APPROVAL;
        return facts.receivedAt.getTime() >= facts.approvedAt.getTime() ? RmaCycleCategory.RECEIVED : RmaCycleCategory.INCONSISTENT_DATES;
    }
    // A cancelled pickup is cancelled even if no cancellation event carries its moment (its age is then N/D).
    if (facts.cancelledAt !== null || facts.pickupStatus === 'cancelled') return RmaCycleCategory.CANCELLED;
    if (facts.pickupStatus !== null && FAILED_STATUSES.includes(facts.pickupStatus)) return RmaCycleCategory.FAILED;
    return RmaCycleCategory.OPEN;
}

function round2(value: number): number {
    return Math.round(value * 100) / 100;
}

/** Whole and fractional days between two moments. */
export function daysBetween(from: Date, to: Date): number {
    return round2((to.getTime() - from.getTime()) / DAY_MS);
}

/** Median of the values: the middle one when odd, the mean of the two middle ones when even. `null` with none. Never mutates the input. */
export function median(values: readonly number[]): number | null {
    if (values.length === 0) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return round2(sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2);
}

/**
 * Age in days of a case that did not reach the warehouse: from the approval to the cut, or to the cancellation for a cancelled one.
 * `null` when the approval is missing (N/D, never guessed). Never negative.
 */
export function unresolvedAgeDays(facts: Pick<RmaCycleFacts, 'approvedAt' | 'cancelledAt'>, category: RmaCycleCategory, now: Date): number | null {
    if (facts.approvedAt === null) return null;
    if (category === RmaCycleCategory.CANCELLED && facts.cancelledAt === null) return null;
    const end = category === RmaCycleCategory.CANCELLED ? (facts.cancelledAt as Date) : now;
    return Math.max(0, daysBetween(facts.approvedAt, end));
}

export interface RmaCaseSample {
    category: RmaCycleCategory;
    /** Days from approval to receipt (received) or age in days (unresolved); `null` when it cannot be measured. */
    days: number | null;
    hasCrmCase: boolean;
}

export interface UnresolvedSummary {
    count: number;
    /** Cases with an age, i.e. with a known approval. */
    measuredCount: number;
    medianAgeDays: number | null;
    oldestAgeDays: number | null;
}

/** Why the median has no value: «N/D» always comes with its cause. */
export type RmaUnavailableReason = 'empty_cohort' | 'no_received_cases' | 'missing_approval';

export interface RmaReceiptMetrics {
    /** Median days of the received cases; `null` is N/D, never 0. */
    medianDays: number | null;
    /** Received cases with a measurable clock: the sample of the median. */
    n: number;
    unavailableReason: RmaUnavailableReason | null;
    receivedCount: number;
    receivedWithoutApprovalCount: number;
    inconsistentDatesCount: number;
    /** Cases without a CRM correlation (any category): reported, they do not invalidate the value. */
    withoutCrmCorrelationCount: number;
    open: UnresolvedSummary;
    failed: UnresolvedSummary;
    cancelled: UnresolvedSummary;
}

function summarizeUnresolved(samples: readonly RmaCaseSample[], category: RmaCycleCategory): UnresolvedSummary {
    const rows = samples.filter((s) => s.category === category);
    const ages = rows.map((s) => s.days).filter((d): d is number => d !== null);
    return { count: rows.length, measuredCount: ages.length, medianAgeDays: median(ages), oldestAgeDays: ages.length > 0 ? Math.max(...ages) : null };
}

export function buildRmaReceiptMetrics(samples: readonly RmaCaseSample[]): RmaReceiptMetrics {
    const measured = samples.filter((s) => s.category === RmaCycleCategory.RECEIVED && s.days !== null).map((s) => s.days as number);
    const count = (category: RmaCycleCategory) => samples.filter((s) => s.category === category).length;
    const receivedWithoutApprovalCount = count(RmaCycleCategory.RECEIVED_WITHOUT_APPROVAL);
    const unavailableReason: RmaUnavailableReason | null = measured.length > 0 ? null
        : samples.length === 0 ? 'empty_cohort'
            : receivedWithoutApprovalCount > 0 ? 'missing_approval' : 'no_received_cases';
    return {
        medianDays: median(measured),
        n: measured.length,
        unavailableReason,
        receivedCount: count(RmaCycleCategory.RECEIVED),
        receivedWithoutApprovalCount,
        inconsistentDatesCount: count(RmaCycleCategory.INCONSISTENT_DATES),
        withoutCrmCorrelationCount: samples.filter((s) => !s.hasCrmCase).length,
        open: summarizeUnresolved(samples, RmaCycleCategory.OPEN),
        failed: summarizeUnresolved(samples, RmaCycleCategory.FAILED),
        cancelled: summarizeUnresolved(samples, RmaCycleCategory.CANCELLED),
    };
}
