import { afterEach, describe, expect, it } from 'vitest';
import { shiftDateOfMilestone } from '../../app/final-review/domain/final-review-timeline.js';
import {
    cutoffBefore,
    evaluateCandidateDates,
    localInstant,
    routeDayFrom,
    type OperatingCalendar,
    type PromiseDateRules,
} from '../../app/planning/domain/operating-calendar.js';
import type { OpenBatch } from '../../app/planning/domain/plan-types.js';
import { batchIsOfferable, type OfferRules } from '../../app/public-tracking/domain/slot-offer.js';
import { classifyStop } from '../../app/route-cutoff/domain/cutoff-eligibility.js';
import { calculateServiceTerm } from '../../modules/dispatch/dispatches/services/service-term.js';
import { validateSettingValue } from '../../modules/settings/utils/setting-value.validator.js';
import { fromNowIfSameDay } from '../../app/planning/domain/sim-params.js';
import type { SimParams } from '../../app/planning/domain/route-simulation.js';
import { envValidation } from '../env.validation.js';
import { isDemoSameDay, setDemoSameDay } from './demo-same-day.js';

// 2026-10-14 is a Wednesday; 2026-10-17 a Saturday. Local times are America/La_Paz (UTC-4).
const calendar: OperatingCalendar = { workingWeekdays: new Set([1, 2, 3, 4, 5]), nonWorkingDates: new Set() };
const rules: PromiseDateRules = { minOperatingDays: 0, maxOperatingDays: 3, routeCutoffTime: '15:00', promiseResponseWindowMinutes: 720 };
const WEDNESDAY_10 = localInstant('2026-10-14', '10:00');

afterEach(() => setDemoSameDay(false));

describe('DEMO_SAME_DAY switch', () => {
    it('is off by default', () => {
        expect(isDemoSameDay()).toBe(false);
    });

    it('is a boolean env var that defaults to false', () => {
        const base = {
            DB_TYPE: 'postgres', DB_HOST: 'h', DB_PORT: 5432, DB_USER: 'u', DB_PASSWORD: 'p', DB_NAME: 'n',
            JWT_SECRET: 's', JWT_REFRESH_SECRET: 'r',
        };
        expect(envValidation.validate(base).value.DEMO_SAME_DAY).toBe(false);
        expect(envValidation.validate({ ...base, DEMO_SAME_DAY: 'true' }).value.DEMO_SAME_DAY).toBe(true);
    });
});

describe('route day (cutoff, final review, notices)', () => {
    it('is the next operating day when off', () => {
        expect(routeDayFrom('2026-10-14', calendar)).toBe('2026-10-15');
    });

    it('is today when on and today operates', () => {
        setDemoSameDay(true);
        expect(routeDayFrom('2026-10-14', calendar)).toBe('2026-10-14');
    });

    it('is still the next operating day when on but today does not operate', () => {
        setDemoSameDay(true);
        expect(routeDayFrom('2026-10-17', calendar)).toBe('2026-10-19');
    });

    it('lets the milestones of D-1 work on today only when on', () => {
        expect(shiftDateOfMilestone('review-end', localInstant('2026-10-14', '12:00'), calendar)).toBe('2026-10-15');
        expect(shiftDateOfMilestone('review-end', localInstant('2026-10-17', '12:00'), calendar)).toBeNull();
        setDemoSameDay(true);
        expect(shiftDateOfMilestone('review-end', localInstant('2026-10-14', '12:00'), calendar)).toBe('2026-10-14');
        expect(shiftDateOfMilestone('reminder', localInstant('2026-10-14', '12:00'), calendar)).toBe('2026-10-14');
    });
});

describe('cutoff of a route day', () => {
    it('is the previous operating day at the cutoff time when off', () => {
        const { cutoffDate, cutoffAt } = cutoffBefore('2026-10-14', '15:00', calendar);
        expect(cutoffDate).toBe('2026-10-13');
        expect(cutoffAt.toISOString()).toBe(localInstant('2026-10-13', '15:00').toISOString());
    });

    it('is the end of the route day itself when on', () => {
        setDemoSameDay(true);
        const { cutoffDate, cutoffAt } = cutoffBefore('2026-10-14', '15:00', calendar);
        expect(cutoffDate).toBe('2026-10-14');
        expect(cutoffAt.toISOString()).toBe(localInstant('2026-10-14', '23:59').toISOString());
    });
});

describe('candidate dates', () => {
    it('never offers D0 when off, even with a minimum of 0 in the rules', () => {
        const candidates = evaluateCandidateDates(WEDNESDAY_10, WEDNESDAY_10, calendar, rules);
        expect(candidates[0].date).toBe('2026-10-14');
        expect(candidates[0].viable).toBe(false);
    });

    it('offers D0 when on, at any hour of the day', () => {
        setDemoSameDay(true);
        const evening = localInstant('2026-10-14', '20:00');
        const candidates = evaluateCandidateDates(WEDNESDAY_10, evening, calendar, rules);
        expect(candidates.map((candidate) => [candidate.operatingDay, candidate.date, candidate.viable]))
            .toEqual([[0, '2026-10-14', true], [1, '2026-10-15', true], [2, '2026-10-16', true], [3, '2026-10-19', true]]);
    });

    it('does not offer D0 when on but today is not an operating day', () => {
        setDemoSameDay(true);
        const saturday = localInstant('2026-10-17', '10:00');
        expect(evaluateCandidateDates(saturday, saturday, calendar, rules)[0].viable).toBe(false);
    });

    it('does not offer a date already in the past when on', () => {
        setDemoSameDay(true);
        const confirmedYesterday = localInstant('2026-10-13', '10:00');
        expect(evaluateCandidateDates(confirmedYesterday, WEDNESDAY_10, calendar, rules)[0]).toMatchObject({ date: '2026-10-13', viable: false });
    });
});

describe('slot offer: same-day batch', () => {
    const offerRules: OfferRules = {
        now: localInstant('2026-10-14', '14:00'),
        calendar,
        routeCutoffTime: '15:00',
        minOperatingDays: 0,
        orderConfirmedAt: WEDNESDAY_10,
        currentShiftDate: '2026-10-14',
        rescheduleWindowDays: 2,
        prepLeadMinutes: 60,
        prepEndTime: '08:15',
    };
    const today = { shiftDate: '2026-10-14' } as OpenBatch;
    const range = { minDate: '2026-10-14', maxDate: '2026-10-16' };

    it('is refused when off (cutoff of D-1 and warehouse preparation have passed)', () => {
        expect(batchIsOfferable(today, offerRules, range)).toBe(false);
    });

    it('is offerable when on', () => {
        setDemoSameDay(true);
        expect(batchIsOfferable(today, offerRules, range)).toBe(true);
    });
});

describe('cutoff eligibility', () => {
    const stop = (notifiedAt: Date | null) => ({ promiseNotifiedAt: notifiedAt, promiseFirmedAt: null, dispatch: { status: 'scheduled', dispatchType: 'delivery' } });
    const notifiedMinutesAgo = new Date(WEDNESDAY_10.getTime() - 5 * 60_000);

    it('keeps a promise answerable for 12 h out of the cutoff when off', () => {
        expect(classifyStop(stop(notifiedMinutesAgo), WEDNESDAY_10, 720)).toBe('window_open');
    });

    it('closes the window at the cutoff itself when on, even without a notice', () => {
        setDemoSameDay(true);
        expect(classifyStop(stop(notifiedMinutesAgo), WEDNESDAY_10, 720)).toBe('window_elapsed');
        expect(classifyStop(stop(null), WEDNESDAY_10, 720)).toBe('window_elapsed');
    });

    it('still leaves out an order that was never approved when on', () => {
        setDemoSameDay(true);
        expect(classifyStop({ ...stop(null), dispatch: { status: 'in_planning', dispatchType: 'delivery' } }, WEDNESDAY_10, 720)).toBe('no_promise');
    });
});

describe('service_min_operating_days', () => {
    it('rejects 0 when off and accepts it when on', () => {
        expect(validateSettingValue('service_min_operating_days', '0')).toContain('from 1 to 7');
        setDemoSameDay(true);
        expect(validateSettingValue('service_min_operating_days', '0')).toBeNull();
        expect(validateSettingValue('service_min_operating_days', '8')).not.toBeNull();
    });

    it('does not relax any other setting when on', () => {
        setDemoSameDay(true);
        expect(validateSettingValue('service_max_operating_days', '0')).not.toBeNull();
    });
});

describe('service term of an order', () => {
    const weekdays = new Set([1, 2, 3, 4, 5]);
    const confirmedAt = '2026-10-14T14:00:00.000Z';

    it('rejects a minimum of 0 when off', () => {
        expect(() => calculateServiceTerm(confirmedAt, 0, 3, weekdays, new Set())).toThrow('Invalid service term settings.');
    });

    it('makes the confirmation date the earliest date when on', () => {
        setDemoSameDay(true);
        expect(calculateServiceTerm(confirmedAt, 0, 3, weekdays, new Set()))
            .toMatchObject({ earliestDate: '2026-10-14', latestDate: '2026-10-19' });
    });

    it('is unchanged for a minimum of 2 when on', () => {
        const off = calculateServiceTerm(confirmedAt, 2, 3, weekdays, new Set());
        setDemoSameDay(true);
        expect(calculateServiceTerm(confirmedAt, 2, 3, weekdays, new Set())).toEqual(off);
    });
});

describe('route start of a same-day plan', () => {
    const params: SimParams = {
        slots: [[540, 660], [660, 780], [840, 960], [960, 1080]].map(([startMinute, endMinute]) => ({ startMinute, endMinute })),
        routeStartMinute: 540, routeEndMinute: 1080, serviceMinutes: 15, marginPct: 20, travelSeconds: () => 0,
    };
    const at1500 = localInstant('2026-10-14', '15:00');

    it('is untouched when off', () => {
        expect(fromNowIfSameDay(params, '2026-10-14', at1500)).toBe(params);
    });

    it('starts at now and drops the slots that already started when on, for today only', () => {
        setDemoSameDay(true);
        const adjusted = fromNowIfSameDay(params, '2026-10-14', at1500);
        expect(adjusted.routeStartMinute).toBe(901);
        expect(adjusted.slots).toEqual([{ startMinute: 960, endMinute: 1080 }]);
        expect(fromNowIfSameDay(params, '2026-10-15', at1500)).toBe(params);
    });

    it('keeps the morning start when now is earlier', () => {
        setDemoSameDay(true);
        const adjusted = fromNowIfSameDay(params, '2026-10-14', localInstant('2026-10-14', '07:00'));
        expect(adjusted.routeStartMinute).toBe(540);
        expect(adjusted.slots).toHaveLength(4);
    });
});
