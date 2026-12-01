import { describe, expect, it } from 'vitest';
import {
    buildPickupAppointmentMetrics,
    classifyPickupAppointment,
    emptyAppointmentCounts,
    PickupAppointmentCategory as C,
    type PickupAppointmentCounts,
    type PickupAppointmentFacts,
} from './appointment-cohort.js';

const END = new Date('2026-11-20T18:00:00Z');
const NOW = new Date('2026-11-25T12:00:00Z');

const facts = (overrides: Partial<PickupAppointmentFacts> = {}): PickupAppointmentFacts => ({
    status: 'scheduled',
    windowEnd: END,
    pickedUpAt: null,
    excludedByCancellation: false,
    cancelledAt: null,
    ...overrides,
});

const counts = (overrides: Partial<PickupAppointmentCounts> = {}): PickupAppointmentCounts => ({ ...emptyAppointmentCounts(), ...overrides });

describe('classifyPickupAppointment', () => {
    it('collection exactly at the end of the window is on time; one millisecond later is late', () => {
        expect(classifyPickupAppointment(facts({ pickedUpAt: END }), NOW)).toBe(C.ON_TIME);
        expect(classifyPickupAppointment(facts({ pickedUpAt: new Date(END.getTime() + 1) }), NOW)).toBe(C.LATE);
        expect(classifyPickupAppointment(facts({ pickedUpAt: new Date(END.getTime() - 1) }), NOW)).toBe(C.ON_TIME);
    });

    it('a window that ends exactly at the cut is not expired yet; strictly before it is', () => {
        expect(classifyPickupAppointment(facts(), END)).toBe(C.NOT_DUE);
        expect(classifyPickupAppointment(facts(), new Date(END.getTime() + 1))).toBe(C.PENDING_OVERDUE);
    });

    it('a future appointment is outside the cohort even if it was collected early', () => {
        expect(classifyPickupAppointment(facts({ pickedUpAt: new Date('2026-11-19T10:00:00Z') }), new Date('2026-11-19T12:00:00Z'))).toBe(C.NOT_DUE);
    });

    it('an expired pending pickup is a breach, with no grace period', () => {
        expect(classifyPickupAppointment(facts({ status: 'scheduled' }), NOW)).toBe(C.PENDING_OVERDUE);
    });

    it('a failed pickup without custody is failed', () => {
        expect(classifyPickupAppointment(facts({ status: 'incident' }), NOW)).toBe(C.FAILED);
        expect(classifyPickupAppointment(facts({ status: 'not_delivered' }), NOW)).toBe(C.FAILED);
    });

    it('a pickup with custody is classified by it even if its status is an incident', () => {
        expect(classifyPickupAppointment(facts({ status: 'incident', pickedUpAt: new Date('2026-11-20T10:00:00Z') }), NOW)).toBe(C.ON_TIME);
    });

    it('a cancellation on or before the end of the window excludes the appointment', () => {
        expect(classifyPickupAppointment(facts({ status: 'cancelled', excludedByCancellation: true, cancelledAt: END }), NOW)).toBe(C.CANCELLED_BEFORE_EXPIRY);
    });

    it('a cancellation after the window ended keeps the breach', () => {
        const cancelledAt = new Date(END.getTime() + 60_000);
        expect(classifyPickupAppointment(facts({ status: 'cancelled', cancelledAt }), NOW)).toBe(C.CANCELLED_AFTER_EXPIRY);
    });

    it('a cancelled pickup with no cancellation moment is still a cancellation after the deadline, not a pending one', () => {
        expect(classifyPickupAppointment(facts({ status: 'cancelled' }), NOW)).toBe(C.CANCELLED_AFTER_EXPIRY);
    });

    it('says the timing is unknown when the status says collected but the custody moment is missing', () => {
        expect(classifyPickupAppointment(facts({ status: 'delivered' }), NOW)).toBe(C.UNKNOWN_TIMING);
    });
});

describe('buildPickupAppointmentMetrics', () => {
    it('numerator on time over on time, late, failed, pending overdue and cancelled after expiry', () => {
        const metrics = buildPickupAppointmentMetrics(counts({
            [C.ON_TIME]: 6, [C.LATE]: 1, [C.FAILED]: 1, [C.PENDING_OVERDUE]: 1, [C.CANCELLED_AFTER_EXPIRY]: 1,
        }));
        expect(metrics).toEqual({ numerator: 6, denominator: 10, n: 10, percentage: 60, unavailableReason: null });
    });

    it('keeps future, cancelled before expiry and unknown timing out of the denominator', () => {
        const metrics = buildPickupAppointmentMetrics(counts({ [C.ON_TIME]: 1, [C.LATE]: 1, [C.NOT_DUE]: 5, [C.CANCELLED_BEFORE_EXPIRY]: 3, [C.UNKNOWN_TIMING]: 2 }));
        expect(metrics).toMatchObject({ numerator: 1, denominator: 2, percentage: 50 });
    });

    it('is N/D (null, not 0) with its cause', () => {
        expect(buildPickupAppointmentMetrics(counts())).toMatchObject({ percentage: null, unavailableReason: 'empty_cohort' });
        expect(buildPickupAppointmentMetrics(counts({ [C.NOT_DUE]: 4 }))).toMatchObject({ percentage: null, unavailableReason: 'empty_cohort' });
        expect(buildPickupAppointmentMetrics(counts({ [C.UNKNOWN_TIMING]: 1 }))).toMatchObject({ percentage: null, unavailableReason: 'missing_pickup_timestamp' });
    });

    it('a real 0 % is not N/D', () => {
        expect(buildPickupAppointmentMetrics(counts({ [C.PENDING_OVERDUE]: 2 }))).toMatchObject({ numerator: 0, denominator: 2, percentage: 0, unavailableReason: null });
    });
});
