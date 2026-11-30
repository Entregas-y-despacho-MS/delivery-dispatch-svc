/**
 * The universe of the fixed cutoff of the indicator: what each dispatch of a route day was at the confirmation deadline.
 * Pure: no Nest, no SQL, no clock.
 *
 * Eligibility is the rule of the D-1 cutoff (`classifyStop`) with one difference: by the deadline many routes are already
 * approved and their dispatches are `assigned`. An approved dispatch has its promise approved, so it counts like a
 * `scheduled` one; read as it is, the rule would call it never approved and drop exactly the covered demand.
 */
import { classifyStop, entersCutoff } from '../../route-cutoff/domain/cutoff-eligibility.js';
import { cutoffExclusion, type CutoffExclusionCode } from '../../planning-snapshots/domain/cutoff-exclusion.js';

/** Version of the eligibility rule stored with each cutoff. It changes when the rule of this file changes. */
export const CONFIRMATION_ELIGIBILITY_RULE_VERSION = 1;

/** Why an eligible dispatch had no confirmed route, in the order of the queue (the first is the most blocked). */
export const BLOCK_REASON_CODES = [
    'without_batch',
    'route_validation_failed',
    'route_provisional',
    'route_pending_review',
    'not_in_confirmed_route',
] as const;

export type BlockReasonCode = (typeof BLOCK_REASON_CODES)[number];

export const BLOCK_REASON_EXPLANATIONS: Record<BlockReasonCode, string> = {
    without_batch: 'The dispatch was not in any route batch.',
    route_validation_failed: 'Its batch did not pass the validation of the planning cutoff.',
    route_provisional: 'Its batch was still provisional.',
    route_pending_review: 'Its batch was waiting for the final approval.',
    not_in_confirmed_route: 'Its batch was approved, but the approved route did not include this dispatch.',
};

/** One dispatch of the route day as it is read at the cutoff (raw facts, nothing decided). */
export interface ConfirmationRead {
    dispatchId: number;
    dispatchTypeId: number;
    dispatchType: string;
    status: string;
    routeBatchId: number | null;
    routeVersion: number | null;
    batchStatus: string | null;
    deliveryZoneId: number | null;
    originWarehouseId: number | null;
    scheduledWindowStart: Date | null;
    promiseNotifiedAt: Date | null;
    promiseFirmedAt: Date | null;
    /** The `confirmed` manifest of its batch, written by the cutoff, that lists it as planned. */
    confirmedManifestId: number | null;
    confirmedRouteVersion: number | null;
    /** The batch was approved, but only after the cutoff (between the deadline and the read). */
    approvedAfterCutoff: boolean;
    /** Failure codes of the last validation of the batch, when it was the one that failed. */
    validationFailure: string | null;
}

export interface ConfirmationEntry {
    dispatchId: number;
    universeStatus: 'eligible' | 'excluded';
    exclusionCode: CutoffExclusionCode | null;
    exclusionDetail: string | null;
    routeBatchId: number | null;
    routeVersion: number | null;
    dispatchTypeId: number;
    deliveryZoneId: number | null;
    originWarehouseId: number | null;
    scheduledWindowStart: Date | null;
    routeConfirmedAtCutoff: boolean;
    confirmedManifestId: number | null;
    blockReasonCode: BlockReasonCode | null;
    blockReasonDetail: string | null;
}

const APPROVED_BATCH_STATUSES = new Set(['confirmed', 'in_execution', 'closed']);
/** Statuses a dispatch only reaches after its route was approved. */
const APPROVED_DISPATCH_STATUSES = new Set(['assigned', 'out_for_delivery', 'in_transit']);

function statusForEligibility(status: string): string {
    if (status === 'pickup_scheduled') return status;
    return status === 'scheduled' || APPROVED_DISPATCH_STATUSES.has(status) ? 'scheduled' : 'in_planning';
}

/** `null` when the facts do not say why: the reason is stored as unknown, never guessed. */
function blockOf(read: ConfirmationRead): { code: BlockReasonCode; detail: string } | null {
    const block = (code: BlockReasonCode, detail = BLOCK_REASON_EXPLANATIONS[code]) => ({ code, detail });
    if (read.routeBatchId === null) return block('without_batch');
    if (read.approvedAfterCutoff) return block('route_pending_review', 'Its batch was approved after the cutoff.');
    if (read.batchStatus === 'provisional') {
        return read.validationFailure === null
            ? block('route_provisional')
            : block('route_validation_failed', `${BLOCK_REASON_EXPLANATIONS.route_validation_failed} Reasons: ${read.validationFailure}.`);
    }
    if (read.batchStatus === 'pending_final_review') return block('route_pending_review');
    if (read.batchStatus !== null && APPROVED_BATCH_STATUSES.has(read.batchStatus)) return block('not_in_confirmed_route');
    return null;
}

export function buildConfirmationUniverse(reads: readonly ConfirmationRead[], cutoffAt: Date, windowMinutes: number): ConfirmationEntry[] {
    return [...reads]
        .sort((a, b) => a.dispatchId - b.dispatchId)
        .map((read) => {
            const covered = read.confirmedManifestId !== null;
            const eligibility = classifyStop(
                {
                    promiseNotifiedAt: read.promiseNotifiedAt,
                    promiseFirmedAt: read.promiseFirmedAt,
                    dispatch: { status: statusForEligibility(read.status), dispatchType: read.dispatchType },
                },
                cutoffAt,
                windowMinutes,
            );
            // A route confirmed by the cutoff is proof enough: it stays in the numerator and in the denominator.
            const eligible = covered || entersCutoff(eligibility);
            const exclusion = eligible ? null : cutoffExclusion(eligibility === 'window_open' ? 'cutoff_window_open' : 'cutoff_no_promise');
            const block = eligible && !covered ? blockOf(read) : null;
            return {
                dispatchId: read.dispatchId,
                universeStatus: eligible ? 'eligible' : 'excluded',
                exclusionCode: exclusion?.code ?? null,
                exclusionDetail: exclusion?.detail ?? null,
                routeBatchId: read.routeBatchId,
                routeVersion: covered ? read.confirmedRouteVersion : read.routeVersion,
                dispatchTypeId: read.dispatchTypeId,
                deliveryZoneId: read.deliveryZoneId,
                originWarehouseId: read.originWarehouseId,
                scheduledWindowStart: read.scheduledWindowStart,
                routeConfirmedAtCutoff: covered,
                confirmedManifestId: read.confirmedManifestId,
                blockReasonCode: block?.code ?? null,
                blockReasonDetail: block?.detail ?? null,
            } satisfies ConfirmationEntry;
        });
}
