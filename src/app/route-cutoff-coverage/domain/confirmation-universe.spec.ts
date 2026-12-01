import { describe, expect, it } from 'vitest';
import { BLOCK_REASON_EXPLANATIONS, buildConfirmationUniverse, type ConfirmationRead } from './confirmation-universe.js';

const CUTOFF = new Date('2026-12-01T20:00:00Z');
const WINDOW = 720;
const minutesBefore = (minutes: number) => new Date(CUTOFF.getTime() - minutes * 60_000);

const read = (over: Partial<ConfirmationRead> = {}): ConfirmationRead => ({
    dispatchId: 1, dispatchTypeId: 1, dispatchType: 'delivery', status: 'scheduled', routeBatchId: 7, routeVersion: 3,
    batchStatus: 'pending_final_review', deliveryZoneId: 2, originWarehouseId: 4, scheduledWindowStart: null,
    promiseNotifiedAt: minutesBefore(WINDOW + 60), promiseFirmedAt: null, confirmedManifestId: null,
    confirmedRouteVersion: null, approvedAfterCutoff: false, validationFailure: null, ...over,
});
const one = (over: Partial<ConfirmationRead> = {}) => buildConfirmationUniverse([read(over)], CUTOFF, WINDOW)[0];

describe('buildConfirmationUniverse', () => {
    it('counts a dispatch of an approved route as eligible and covered, with the version of the confirmed route', () => {
        const entry = one({ status: 'assigned', batchStatus: 'confirmed', confirmedManifestId: 9, confirmedRouteVersion: 4, routeVersion: 5 });
        expect(entry).toMatchObject({ universeStatus: 'eligible', routeConfirmedAtCutoff: true, confirmedManifestId: 9, routeVersion: 4, blockReasonCode: null });
    });

    it('keeps an assigned dispatch outside the confirmed route in the denominator', () => {
        expect(one({ status: 'assigned', batchStatus: 'confirmed' })).toMatchObject({ universeStatus: 'eligible', routeConfirmedAtCutoff: false, blockReasonCode: 'not_in_confirmed_route' });
    });

    it('judges the customer window at the cutoff, not at the time of the read', () => {
        expect(one({ promiseNotifiedAt: minutesBefore(WINDOW) }).universeStatus).toBe('eligible');
        expect(one({ promiseNotifiedAt: minutesBefore(WINDOW - 1) })).toMatchObject({ universeStatus: 'excluded', exclusionCode: 'cutoff_window_open', blockReasonCode: null });
    });

    it('excludes a delivery that never had an approved promise, with or without a batch', () => {
        for (const over of [{ status: 'in_planning' }, { status: 'pending', routeBatchId: null, routeVersion: null, batchStatus: null }]) {
            expect(one(over)).toMatchObject({ universeStatus: 'excluded', exclusionCode: 'cutoff_no_promise' });
        }
    });

    it('counts the pickups, which have no delivery promise', () => {
        expect(one({ dispatchType: 'warehouse_return_pickup', status: 'pickup_scheduled', promiseNotifiedAt: null }).universeStatus).toBe('eligible');
        expect(one({ dispatchType: 'supplier_pickup', status: 'pending', promiseNotifiedAt: null }).universeStatus).toBe('eligible');
    });

    it.each([
        ['without_batch', { routeBatchId: null, routeVersion: null, batchStatus: null }],
        ['route_validation_failed', { batchStatus: 'provisional', validationFailure: 'capacity_exceeded' }],
        ['route_provisional', { batchStatus: 'provisional' }],
        ['route_pending_review', { batchStatus: 'pending_final_review' }],
        ['route_pending_review', { batchStatus: 'confirmed', status: 'assigned', approvedAfterCutoff: true }],
    ])('says why there was no confirmed route: %s', (code, over) => {
        const entry = one(over as Partial<ConfirmationRead>);
        expect(entry.blockReasonCode).toBe(code);
        expect(entry.blockReasonDetail).toBeTruthy();
    });

    it('names the validation failures, and leaves unknown what the facts do not say', () => {
        expect(one({ batchStatus: 'provisional', validationFailure: 'capacity_exceeded' }).blockReasonDetail)
            .toBe(`${BLOCK_REASON_EXPLANATIONS.route_validation_failed} Reasons: capacity_exceeded.`);
        expect(one({ batchStatus: 'something_new' })).toMatchObject({ blockReasonCode: null, blockReasonDetail: null });
    });
});
