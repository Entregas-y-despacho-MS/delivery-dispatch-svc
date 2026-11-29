import type { EntityManager } from 'typeorm';
import { DispatchStatusEnum } from '../../../shared/enums/dispatch-status.enum.js';

/**
 * Writers of `dispatch_promise_events`, the append-only history of what each delivery was promised. Every one runs in
 * the transaction of the operation it records (`manager`), with the dispatch already locked by it, so the history and
 * the change commit or roll back together. Only deliveries are recorded. Plain SQL and no state, like the writes of
 * the operations that call them. The eligibility rules live in the view `dispatch_measured_promises`.
 */
export type PromiseSource = 'approval' | 'coordinator_reschedule' | 'customer_reschedule';
export type CancellationSource = 'coordinator_cancellation' | 'order_cancellation';

export interface PromiseRecord {
    dispatchId: number;
    source: PromiseSource;
    requestedBy: 'coordinator' | 'customer';
    actorUserId?: number | null;
    rescheduleId?: number | null;
}

const IS_DELIVERY_SQL = `EXISTS (SELECT 1 FROM dispatch_types t WHERE t.dispatch_type_id = d.dispatch_type_id AND t.name = 'delivery')`;

/** The window `d` holds now is not the last one recorded (or nothing is recorded yet). */
const WINDOW_CHANGED_SQL = `NOT COALESCE(
           (SELECT p.window_start = d.scheduled_window_start AND p.window_end = d.scheduled_window_end
              FROM dispatch_promise_events p
             WHERE p.dispatch_id = d.dispatch_id AND p.event_type = 'promised'
             ORDER BY p.effective_at DESC, p.dispatch_promise_event_id DESC LIMIT 1), FALSE)`;

const HAS_PROMISE_SQL = `EXISTS (SELECT 1 FROM dispatch_promise_events p WHERE p.dispatch_id = d.dispatch_id AND p.event_type = 'promised')`;

/**
 * Records the window the dispatch holds now as its promise; call it after the update that sets it. Approving the same
 * window again adds nothing.
 */
export async function recordPromise(manager: EntityManager, record: PromiseRecord): Promise<void> {
    await manager.query(
        `INSERT INTO dispatch_promise_events
                (dispatch_id, dispatch_reschedule_id, actor_user_id, event_type, source, requested_by, window_start, window_end, effective_at)
         SELECT d.dispatch_id, $2::int, $3::int, 'promised', $4, $5, d.scheduled_window_start, d.scheduled_window_end, NOW()
           FROM dispatches d
          WHERE d.dispatch_id = $1 AND ${IS_DELIVERY_SQL}
            AND d.scheduled_window_start IS NOT NULL AND d.scheduled_window_end >= d.scheduled_window_start
            AND ${WINDOW_CHANGED_SQL}`,
        [record.dispatchId, record.rescheduleId ?? null, record.actorUserId ?? null, record.source, record.requestedBy],
    );
}

/**
 * Call it BEFORE a rescheduling moves the window. A delivery with no history (promised before the history existed and
 * not covered by its backfill) gets the window about to be replaced as its first promise, marked as reconstructed.
 */
export async function keepReplacedPromise(manager: EntityManager, dispatchId: number): Promise<void> {
    await manager.query(
        `INSERT INTO dispatch_promise_events
                (dispatch_id, event_type, source, window_start, window_end, effective_at, reconstructed)
         SELECT d.dispatch_id, 'promised', 'previous_window', d.scheduled_window_start, d.scheduled_window_end,
                LEAST(COALESCE(d.promise_notified_at, d.created_at), NOW()), TRUE
           FROM dispatches d
          WHERE d.dispatch_id = $1 AND ${IS_DELIVERY_SQL}
            AND d.scheduled_window_start IS NOT NULL AND d.scheduled_window_end >= d.scheduled_window_start
            AND NOT ${HAS_PROMISE_SQL}`,
        [dispatchId],
    );
}

/**
 * Stops whose slot moved because the route around them changed. Only an approved one (`scheduled`) had a promise to
 * change: one waiting for approval takes its new window when it is approved.
 */
export async function recordRouteShifts(manager: EntityManager, dispatchIds: number[]): Promise<void> {
    if (dispatchIds.length === 0) return;
    await manager.query(
        `INSERT INTO dispatch_promise_events
                (dispatch_id, event_type, source, requested_by, window_start, window_end, effective_at)
         SELECT d.dispatch_id, 'promised', 'route_shift', 'system', d.scheduled_window_start, d.scheduled_window_end, NOW()
           FROM dispatches d
           JOIN dispatch_statuses s ON s.dispatch_status_id = d.dispatch_status_id AND s.name = $2
          WHERE d.dispatch_id = ANY($1::int[]) AND ${IS_DELIVERY_SQL}
            AND d.scheduled_window_start IS NOT NULL AND d.scheduled_window_end >= d.scheduled_window_start
            AND ${HAS_PROMISE_SQL}
            AND ${WINDOW_CHANGED_SQL}
          ORDER BY d.dispatch_id`,
        [dispatchIds, DispatchStatusEnum.SCHEDULED],
    );
}

/**
 * The cancellation of a promised delivery, at the moment it happened. Who asked for it is not recorded today, so
 * `requested_by` stays NULL. A delivery that was never promised is not part of any cohort and is not recorded.
 */
export async function recordPromiseCancellation(
    manager: EntityManager,
    record: { dispatchId: number; source: CancellationSource; occurredAt: Date; actorUserId?: number | null },
): Promise<void> {
    await manager.query(
        `INSERT INTO dispatch_promise_events (dispatch_id, actor_user_id, event_type, source, effective_at)
         SELECT d.dispatch_id, $2::int, 'cancelled', $3, $4::timestamptz
           FROM dispatches d
          WHERE d.dispatch_id = $1 AND ${HAS_PROMISE_SQL}
         ON CONFLICT (dispatch_id) WHERE event_type = 'cancelled' DO NOTHING`,
        [record.dispatchId, record.actorUserId ?? null, record.source, record.occurredAt],
    );
}
