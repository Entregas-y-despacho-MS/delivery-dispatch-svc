import { percentage } from '../../delivery-promise/domain/percentage.js';

/**
 * ST-387.2 (ES-387, KPI 6) — supplier-pickup appointments met inside the accepted window / eligible appointments whose deadline expired.
 * The repository returns the raw facts of each appointment (the one `supplier_pickup_measured_appointments` measures against) and this is
 * the only place that decides what they mean, so the counts, the rate and the detail cannot disagree. It knows nothing of the RMA clock.
 */
export enum PickupAppointmentCategory {
    /** Expired and the carrier took custody on or before the end of the accepted window. */
    ON_TIME = 'onTime',
    /** Expired and the carrier took custody after the end of the accepted window. */
    LATE = 'late',
    /** Expired, no custody, and the pickup failed (`incident`, `not_delivered`): a breach. */
    FAILED = 'failed',
    /** Expired, no custody and still active: a breach by the agreed rule (no grace period). */
    PENDING_OVERDUE = 'pendingOverdue',
    /** Cancelled after the window ended and never collected: the breach is kept, the cancellation does not erase it. */
    CANCELLED_AFTER_EXPIRY = 'cancelledAfterExpiry',
    /** Deadline not reached yet (even if collected early): outside the cohort. */
    NOT_DUE = 'notDue',
    /** Cancelled on or before the end of the window: excluded, counted apart. */
    CANCELLED_BEFORE_EXPIRY = 'cancelledBeforeExpiry',
    /** Expired and the status says it was collected, but the custody moment is missing: N/D, never guessed. */
    UNKNOWN_TIMING = 'unknownTiming',
}

/** Eligible appointments: the denominator. Everything but the numerator is a breach. */
export const ELIGIBLE_CATEGORIES: readonly PickupAppointmentCategory[] = [
    PickupAppointmentCategory.ON_TIME,
    PickupAppointmentCategory.LATE,
    PickupAppointmentCategory.FAILED,
    PickupAppointmentCategory.PENDING_OVERDUE,
    PickupAppointmentCategory.CANCELLED_AFTER_EXPIRY,
];

/** The breaches, in the order the detail lists them. */
export const BREACH_CATEGORIES: readonly PickupAppointmentCategory[] = ELIGIBLE_CATEGORIES.filter((c) => c !== PickupAppointmentCategory.ON_TIME);

const FAILED_STATUSES: readonly string[] = ['incident', 'not_delivered'];
/** Statuses that say the cargo was collected; with no custody moment the time is unknown. */
const COLLECTED_STATUSES: readonly string[] = ['picked_up_in_transit', 'delivered', 'returned_to_warehouse'];

export interface PickupAppointmentFacts {
    status: string;
    /** End of the accepted window (the one measured, not necessarily the last one). */
    windowEnd: Date;
    /** Moment the carrier confirmed the collection. Not the arrival at the warehouse and not the inventory receipt. */
    pickedUpAt: Date | null;
    /** The view's own verdict: cancelled on or before the end of the window. */
    excludedByCancellation: boolean;
    cancelledAt: Date | null;
}

/** `now` is the cut: an appointment is expired when the end of its window is strictly before it. */
export function classifyPickupAppointment(facts: PickupAppointmentFacts, now: Date): PickupAppointmentCategory {
    if (facts.excludedByCancellation) return PickupAppointmentCategory.CANCELLED_BEFORE_EXPIRY;
    if (facts.windowEnd.getTime() >= now.getTime()) return PickupAppointmentCategory.NOT_DUE;
    if (facts.pickedUpAt !== null) {
        return facts.pickedUpAt.getTime() <= facts.windowEnd.getTime() ? PickupAppointmentCategory.ON_TIME : PickupAppointmentCategory.LATE;
    }
    if (COLLECTED_STATUSES.includes(facts.status)) return PickupAppointmentCategory.UNKNOWN_TIMING;
    if (FAILED_STATUSES.includes(facts.status)) return PickupAppointmentCategory.FAILED;
    // A cancelled pickup is a cancellation after the deadline even if no event carries its moment (the view already excluded the early ones).
    if (facts.cancelledAt !== null || facts.status === 'cancelled') return PickupAppointmentCategory.CANCELLED_AFTER_EXPIRY;
    return PickupAppointmentCategory.PENDING_OVERDUE;
}

export type PickupAppointmentCounts = Record<PickupAppointmentCategory, number>;

export function emptyAppointmentCounts(): PickupAppointmentCounts {
    return Object.fromEntries(Object.values(PickupAppointmentCategory).map((category) => [category, 0])) as PickupAppointmentCounts;
}

/** Why the rate has no value: «N/D» always comes with its cause. */
export type PickupAppointmentUnavailableReason = 'empty_cohort' | 'missing_pickup_timestamp';

export interface PickupAppointmentMetrics {
    numerator: number;
    denominator: number;
    n: number;
    /** `null` is N/D, never 0. */
    percentage: number | null;
    unavailableReason: PickupAppointmentUnavailableReason | null;
}

export function buildPickupAppointmentMetrics(counts: PickupAppointmentCounts): PickupAppointmentMetrics {
    const denominator = ELIGIBLE_CATEGORIES.reduce((sum, category) => sum + counts[category], 0);
    const unavailableReason: PickupAppointmentUnavailableReason | null = denominator > 0 ? null
        : counts[PickupAppointmentCategory.UNKNOWN_TIMING] > 0 ? 'missing_pickup_timestamp' : 'empty_cohort';
    return {
        numerator: counts[PickupAppointmentCategory.ON_TIME],
        denominator,
        n: denominator,
        percentage: percentage(counts[PickupAppointmentCategory.ON_TIME], denominator),
        unavailableReason,
    };
}
