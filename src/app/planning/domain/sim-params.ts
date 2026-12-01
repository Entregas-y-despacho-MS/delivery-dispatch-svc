/**
 * The parameters of a route simulation, from the operational settings (ST-50.2; ST-224.1 reuses them).
 * Pure. One definition for everyone who simulates a route (the plan generator and the customer's
 * rescheduling), so a stop is judged feasible by the same rules wherever the question is asked.
 */
import { isDemoSameDay } from '../../../config/helpers/demo-same-day.js';
import { localDate, minutesOfDay } from './operating-calendar.js';
import type { PlanningSettings } from './planning-settings.js';
import type { SimParams, TravelSeconds } from './route-simulation.js';
import { buildTimeSlots } from './time-slots.js';

export function buildSimParams(settings: PlanningSettings, travelSeconds: TravelSeconds): SimParams {
    return {
        slots: buildTimeSlots(settings.morningWindow, settings.afternoonWindow, settings.slotDurationMinutes),
        routeStartMinute: minutesOfDay(settings.morningWindow.start),
        routeEndMinute: minutesOfDay(settings.afternoonWindow.end),
        serviceMinutes: settings.stopServiceMinutes,
        marginPct: settings.planningMarginPct,
        travelSeconds,
    };
}

/**
 * DEMO_SAME_DAY: a route planned for today cannot leave the depot or promise a slot in the past. For `date`
 * equal to today it starts at the next whole minute from `now` and drops the slots that already started.
 * Any other date, or the flag off, returns `params` untouched. Only the plan generator calls it: the cutoff
 * and the revalidation keep the promised windows fixed, so they must not move the start.
 */
export function fromNowIfSameDay(params: SimParams, date: string, now: Date): SimParams {
    if (!isDemoSameDay() || date !== localDate(now)) return params;
    const [hours, minutes] = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'America/La_Paz', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).format(now).split(':').map(Number);
    const nowMinute = hours * 60 + minutes + 1;
    return {
        ...params,
        routeStartMinute: Math.max(params.routeStartMinute, nowMinute),
        slots: params.slots.filter((slot) => slot.startMinute >= nowMinute),
    };
}
