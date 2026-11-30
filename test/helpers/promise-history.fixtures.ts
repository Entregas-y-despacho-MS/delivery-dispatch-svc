import type { DataSource, EntityManager } from 'typeorm';

/** One window the customer was promised, and from when it ruled. */
export interface PromisedWindow {
    window: [string, string];
    /** Moment from which this promise rules (ISO). A change made on or before the end of the one in force replaces it; a later one does not. */
    at: string;
    source?: string;
    requestedBy?: 'customer' | 'coordinator' | 'system' | null;
    reconstructed?: boolean;
}

export interface PromiseCancellation {
    /** Moment of the cancellation (ISO). On or before the end of the measured promise it leaves the delivery out of the OTD. */
    at: string;
    source?: 'coordinator_cancellation' | 'order_cancellation';
}

/**
 * Writes the promise history of ST-383.1 (`dispatch_promise_events`) for a dispatch a suite inserted by hand: the OTD
 * measures the promise of that history, not the window `dispatches` holds. Rows are removed in cascade with the dispatch.
 * A window that ends before it starts is not a promise (the table rejects it): pass none for it.
 */
export async function insertPromiseHistory(
    db: DataSource | EntityManager,
    dispatchId: number,
    promises: readonly PromisedWindow[],
    cancellation?: PromiseCancellation,
): Promise<void> {
    for (const [index, promise] of promises.entries()) {
        await db.query(
            `INSERT INTO dispatch_promise_events (dispatch_id, event_type, source, requested_by, window_start, window_end, effective_at, reconstructed)
             VALUES ($1, 'promised', $2, $3, $4, $5, $6, $7)`,
            [dispatchId, promise.source ?? (index === 0 ? 'approval' : 'coordinator_reschedule'), promise.requestedBy ?? null, promise.window[0], promise.window[1], promise.at, promise.reconstructed ?? false],
        );
    }
    if (cancellation) {
        await db.query(
            `INSERT INTO dispatch_promise_events (dispatch_id, event_type, source, effective_at) VALUES ($1, 'cancelled', $2, $3)`,
            [dispatchId, cancellation.source ?? 'coordinator_cancellation', cancellation.at],
        );
    }
}

const FIVE_DAYS_MS = 5 * 24 * 3_600_000;

/** The ISO moment five days before a window opens: the promise was made well before it. */
export const promisedBefore = (windowStart: string): string => new Date(Date.parse(windowStart) - FIVE_DAYS_MS).toISOString();
