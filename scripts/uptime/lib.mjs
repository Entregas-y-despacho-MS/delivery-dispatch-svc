// Pure rules of the availability measurement: how one probe is classified and how the availability of the rolling
// window is calculated from the stored samples. No I/O here, so every rule can be tested.

export const WINDOW_DAYS = 30;
export const TARGET_PERCENT = 99.5;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** `available` and `interrupted` say something about the service; `monitor` only says that the probe could not tell. */
export const STATUS = Object.freeze({ AVAILABLE: 'available', INTERRUPTED: 'interrupted', MONITOR: 'monitor' });

/**
 * One probe result. `ready` and `live` are `{ httpStatus, body }` or `{ failure }` (a short code, never a message);
 * `internet` says whether an unrelated address answered, and is only needed when the service did not answer at all.
 */
export function classify({ ready, live, internet }) {
    if (ready.httpStatus === 200 && ready.body?.status === 'ok') return { status: STATUS.AVAILABLE, cause: null };
    if (ready.failure !== undefined) {
        return internet === false
            ? { status: STATUS.MONITOR, cause: 'monitor_network' }
            : { status: STATUS.INTERRUPTED, cause: 'service_unreachable' };
    }
    // The service keeps the failed check under `error`; the raw health report also lists it under `details`.
    const database = ready.body?.error?.database ?? ready.body?.details?.database;
    if (ready.httpStatus === 503 && database?.status === 'down') return { status: STATUS.INTERRUPTED, cause: 'database' };
    if (ready.httpStatus === 503 && live?.httpStatus === 200) return { status: STATUS.INTERRUPTED, cause: 'not_ready' };
    // A redirect (not followed), 401, 404 or 429 mean that the probe asks the wrong thing: that is not an outage.
    if ((ready.httpStatus >= 300 && ready.httpStatus < 400) || [401, 404, 429].includes(ready.httpStatus)) {
        return { status: STATUS.MONITOR, cause: 'monitor_request_rejected' };
    }
    return { status: STATUS.INTERRUPTED, cause: 'service_error' };
}

const time = (value, name) => {
    const ms = Date.parse(value);
    if (Number.isNaN(ms)) throw new Error(`Invalid date in ${name}: ${value}`);
    return ms;
};

/** Only approved exclusions count. Returns merged `[from, to]` pairs in milliseconds. */
export function approvedExclusions(list) {
    const ranges = list
        .filter((item) => typeof item.approvedBy === 'string' && item.approvedBy.trim() !== '')
        .map((item) => {
            if (typeof item.reason !== 'string' || item.reason.trim() === '') throw new Error('An exclusion needs a reason');
            const range = [time(item.from, 'exclusion.from'), time(item.to, 'exclusion.to')];
            if (range[1] <= range[0]) throw new Error('An exclusion must end after it starts');
            return range;
        })
        .sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const [from, to] of ranges) {
        const last = merged[merged.length - 1];
        if (last && from <= last[1]) last[1] = Math.max(last[1], to);
        else merged.push([from, to]);
    }
    return merged;
}

const overlap = (from, to, ranges) =>
    ranges.reduce((sum, [a, b]) => sum + Math.max(0, Math.min(to, b) - Math.max(from, a)), 0);

const percent = (part, whole) => (whole > 0 ? Math.floor((part / whole) * 100_000) / 1000 : null);

/**
 * Availability of the rolling window that ends at `now`. The window never starts before the first valid probe.
 * A sample speaks for the time until the next one, at most one interval plus the grace; the rest of the time is
 * `unobserved`, as is the time covered by a probe that could not tell. Nothing is assumed about unobserved time.
 */
export function summarize(samples, { now, intervalSeconds = 300, graceSeconds = 60, exclusions = [] }) {
    const end = time(now, 'now');
    const ordered = samples
        .map((sample) => ({ ...sample, ms: time(sample.at, 'sample.at') }))
        .filter((sample) => sample.ms <= end)
        .sort((a, b) => a.ms - b.ms);
    const first = ordered.find((sample) => sample.status !== STATUS.MONITOR);
    const base = { targetPercent: TARGET_PERCENT, windowDays: WINDOW_DAYS, intervalSeconds, graceSeconds };
    if (!first) return { ...base, startedAt: null, verdict: 'not_started' };

    const from = Math.max(first.ms, end - WINDOW_DAYS * DAY);
    const excluded = approvedExclusions(exclusions);
    const hold = (intervalSeconds + graceSeconds) * 1000;
    const spent = { [STATUS.AVAILABLE]: 0, [STATUS.INTERRUPTED]: 0, [STATUS.MONITOR]: 0 };
    const causes = {};
    ordered.forEach((sample, index) => {
        const next = ordered[index + 1]?.ms ?? end;
        const start = Math.max(sample.ms, from);
        const stop = Math.min(next, sample.ms + hold, end);
        if (stop <= start) return;
        const length = stop - start - overlap(start, stop, excluded);
        spent[sample.status] += length;
        if (sample.status === STATUS.INTERRUPTED) causes[sample.cause] = (causes[sample.cause] ?? 0) + length / MINUTE;
    });

    const excludedMs = overlap(from, end, excluded);
    const eligible = end - from - excludedMs;
    const observed = spent[STATUS.AVAILABLE] + spent[STATUS.INTERRUPTED];
    const unobserved = Math.max(0, eligible - observed);
    const complete = end - first.ms >= WINDOW_DAYS * DAY;

    // Bounds over the whole eligible time: every unobserved minute counted as down, or every one as up.
    const lowest = percent(spent[STATUS.AVAILABLE], eligible);
    const highest = percent(spent[STATUS.AVAILABLE] + unobserved, eligible);
    let verdict = 'pending';
    if (complete) {
        if (lowest !== null && lowest >= TARGET_PERCENT) verdict = 'met';
        else if (highest !== null && highest < TARGET_PERCENT) verdict = 'not_met';
        else verdict = 'inconclusive';
    }

    const minutes = (ms) => Math.round((ms / MINUTE) * 100) / 100;
    return {
        ...base,
        startedAt: first.at,
        from: new Date(from).toISOString(),
        to: new Date(end).toISOString(),
        windowComplete: complete,
        completesAt: new Date(first.ms + WINDOW_DAYS * DAY).toISOString(),
        minutes: {
            eligible: minutes(eligible),
            available: minutes(spent[STATUS.AVAILABLE]),
            interrupted: minutes(spent[STATUS.INTERRUPTED]),
            unobserved: minutes(unobserved),
            monitorFailure: minutes(spent[STATUS.MONITOR]),
            excluded: minutes(excludedMs),
        },
        interruptedMinutesByCause: Object.fromEntries(Object.entries(causes).map(([k, v]) => [k, Math.round(v * 100) / 100])),
        availabilityPercent: percent(spent[STATUS.AVAILABLE], observed),
        coveragePercent: percent(observed, eligible),
        lowestPossiblePercent: lowest,
        highestPossiblePercent: highest,
        verdict,
    };
}

export const CSV_COLUMNS = ['at', 'status', 'cause', 'readyStatus', 'liveStatus', 'durationMs', 'target'];

/** The samples as CSV. Every value is written by the probe itself, never taken from a response body. */
export function toCsv(samples) {
    const cell = (value) => {
        const text = value === null || value === undefined ? '' : String(value);
        const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
        return /[",;\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
    };
    return [CSV_COLUMNS, ...samples.map((sample) => CSV_COLUMNS.map((column) => sample[column]))]
        .map((row) => row.map(cell).join(',') + '\r\n')
        .join('');
}

export const parseJsonLines = (text) => text.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line));
