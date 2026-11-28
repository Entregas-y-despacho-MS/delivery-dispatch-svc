// ST-310.5: rules of the availability probe and of the 30-day calculation.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
// @ts-expect-error plain ESM script without type declarations
import { approvedExclusions, classify, parseJsonLines, summarize, toCsv } from '../../scripts/uptime/lib.mjs';
// @ts-expect-error plain ESM script without type declarations
import { probe, safeBaseUrl } from '../../scripts/uptime/probe.mjs';

const ok = { httpStatus: 200, body: { status: 'ok' } };

describe('classify', () => {
    it.each([
        ['a healthy answer', { ready: ok }, 'available', null],
        ['database down, as the service reshapes it', { ready: { httpStatus: 503, body: { error: { database: { status: 'down' } } } } }, 'interrupted', 'database'],
        ['database down, as the raw health report', { ready: { httpStatus: 503, body: { details: { database: { status: 'down' } } } } }, 'interrupted', 'database'],
        ['another check failing with the process alive', { ready: { httpStatus: 503, body: {} }, live: ok }, 'interrupted', 'not_ready'],
        ['a proxy without a backend', { ready: { httpStatus: 502, body: null }, live: { httpStatus: 502, body: null } }, 'interrupted', 'service_error'],
        ['a 200 that is not the health report', { ready: { httpStatus: 200, body: null } }, 'interrupted', 'service_error'],
        ['no answer while the monitor has network', { ready: { failure: 'timeout' }, internet: true }, 'interrupted', 'service_unreachable'],
        ['no answer and no network in the monitor', { ready: { failure: 'ENOTFOUND' }, internet: false }, 'monitor', 'monitor_network'],
        ['a route that does not exist', { ready: { httpStatus: 404, body: null } }, 'monitor', 'monitor_request_rejected'],
        ['a base URL that redirects, such as http instead of https', { ready: { httpStatus: 308, body: null } }, 'monitor', 'monitor_request_rejected'],
        ['a probe rejected by the rate limit', { ready: { httpStatus: 429, body: null } }, 'monitor', 'monitor_request_rejected'],
    ])('%s', (_name, input, status, cause) => {
        expect(classify(input)).toEqual({ status, cause });
    });
});

describe('summarize', () => {
    const start = Date.parse('2027-01-01T00:00:00.000Z');
    const at = (minutes: number) => new Date(start + minutes * 60_000).toISOString();
    const sample = (minutes: number, status = 'available', cause: string | null = null) => ({ at: at(minutes), status, cause });
    const every5 = (count: number, status = 'available') => Array.from({ length: count }, (_, i) => sample(i * 5, status));
    const MONTH = 30 * 24 * 60;

    it('has not started without a valid probe, even with monitor failures stored', () => {
        expect(summarize([], { now: at(10) }).verdict).toBe('not_started');
        expect(summarize([sample(0, 'monitor', 'monitor_network')], { now: at(10) })).toMatchObject({ startedAt: null, verdict: 'not_started' });
    });

    it('starts at the first valid probe, not at an earlier monitor failure', () => {
        const report = summarize([sample(0, 'monitor'), sample(5)], { now: at(10) });
        expect(report.startedAt).toBe(at(5));
        expect(report.minutes).toMatchObject({ eligible: 5, available: 5, unobserved: 0 });
    });

    it('splits the time between available and interrupted, by cause', () => {
        const report = summarize([sample(0), sample(5, 'interrupted', 'database'), sample(10), sample(15)], { now: at(20) });
        expect(report.minutes).toMatchObject({ eligible: 20, available: 15, interrupted: 5, unobserved: 0 });
        expect(report.interruptedMinutesByCause).toEqual({ database: 5 });
        expect(report.availabilityPercent).toBe(75);
        expect(report.verdict).toBe('pending');
    });

    it('does not stretch a sample over a gap: that time is unobserved, neither up nor down', () => {
        const report = summarize([sample(0), sample(60)], { now: at(65) });
        expect(report.minutes).toMatchObject({ eligible: 65, available: 11, unobserved: 54 });
        expect(report.availabilityPercent).toBe(100);
        expect(report.coveragePercent).toBe(16.923);
    });

    it('reports a monitor failure apart and does not count it as an outage', () => {
        const report = summarize([sample(0), sample(5, 'monitor', 'monitor_network'), sample(10)], { now: at(15) });
        expect(report.minutes).toMatchObject({ available: 10, interrupted: 0, unobserved: 5, monitorFailure: 5 });
    });

    it('takes approved exclusions out of the eligible time and ignores the ones without approval', () => {
        const samples = [sample(0), sample(5, 'interrupted', 'service_error'), sample(10)];
        const window = { from: at(5), to: at(10), reason: 'deploy' };
        expect(summarize(samples, { now: at(15), exclusions: [window] }).availabilityPercent).toBe(66.666);
        const approved = summarize(samples, { now: at(15), exclusions: [{ ...window, approvedBy: 'team' }] });
        expect(approved.minutes).toMatchObject({ eligible: 10, interrupted: 0, excluded: 5 });
        expect(approved.availabilityPercent).toBe(100);
    });

    it('merges overlapping exclusions and rejects a malformed approved one', () => {
        const item = (from: number, to: number) => ({ from: at(from), to: at(to), reason: 'r', approvedBy: 'a' });
        expect(approvedExclusions([item(0, 10), item(5, 20)])).toEqual([[start, start + 20 * 60_000]]);
        expect(() => approvedExclusions([item(10, 5)])).toThrow(/end after/);
        expect(() => approvedExclusions([{ ...item(0, 5), reason: ' ' }])).toThrow(/reason/);
    });

    it('never declares the target before 30 days, however good the samples are', () => {
        const report = summarize(every5(MONTH / 5 - 1), { now: at(MONTH - 5) });
        expect(report).toMatchObject({ windowComplete: false, verdict: 'pending', availabilityPercent: 100, completesAt: at(MONTH) });
    });

    it('meets the target after 30 days of continuous good samples', () => {
        expect(summarize(every5(MONTH / 5), { now: at(MONTH) })).toMatchObject({ windowComplete: true, verdict: 'met', coveragePercent: 100 });
    });

    // 99.5 % of 30 days leaves 216 minutes: 43 samples of 5 minutes fit, 44 do not.
    it.each([[43, 'met'], [44, 'not_met']])('with %i samples down the verdict is %s', (down, verdict) => {
        const samples = every5(MONTH / 5).map((s, i) => (i < down ? { ...s, status: 'interrupted', cause: 'service_error' } : s));
        expect(summarize(samples, { now: at(MONTH) }).verdict).toBe(verdict);
    });

    it('is inconclusive when too much of a complete window was not observed', () => {
        const samples = every5(MONTH / 5).filter((_, i) => i % 2 === 0);
        expect(summarize(samples, { now: at(MONTH) })).toMatchObject({ availabilityPercent: 100, verdict: 'inconclusive' });
    });

    it('only looks at the last 30 days: an old outage leaves the window', () => {
        const samples = every5((MONTH + 100) / 5);
        samples[1] = sample(5, 'interrupted', 'service_error');
        const report = summarize(samples, { now: at(MONTH + 100) });
        expect(report.from).toBe(at(100));
        expect(report.minutes).toMatchObject({ eligible: MONTH, interrupted: 0 });
    });
});

describe('evidence', () => {
    it('reads one sample per line and exports them as CSV without running formulas', () => {
        const samples = parseJsonLines('{"at":"2027-01-01T00:00:00Z","status":"interrupted","readyStatus":502,"target":"=x;y"}\n\n');
        expect(toCsv(samples)).toBe('at,status,cause,readyStatus,liveStatus,durationMs,target\r\n2027-01-01T00:00:00Z,interrupted,,502,,,"\'=x;y"\r\n');
    });

    it.each(['https://user:secret@host/api', 'https://host/api?key=secret', 'https://host/api#x', 'ftp://host'])(
        'rejects a base URL that could store a secret or is not HTTP: %s', (url) => {
            expect(() => safeBaseUrl(url)).toThrow();
        });
});

describe('probe against a local server', () => {
    let server: Server;
    let base: string;
    let mode: 'up' | 'database' | 'hang' = 'up';

    beforeAll(async () => {
        server = createServer((req, res) => {
            if (mode === 'hang') return;
            if (req.url === '/control') return void res.writeHead(204).end();
            const down = mode === 'database' && req.url === '/api/health/ready';
            res.writeHead(down ? 503 : 200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(down ? { error: { database: { status: 'down', message: 'password=hunter2' } } } : { status: 'ok' }));
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterAll(() => {
        server.closeAllConnections();
        server.close();
    });

    const run = (extra: object = {}) => probe({ baseUrl: `${base}/api/`, controlUrl: `${base}/control`, timeoutMs: 300, ...extra });

    it('records a healthy service without asking liveness', async () => {
        mode = 'up';
        expect(await run()).toMatchObject({ status: 'available', readyStatus: 200, liveStatus: null, target: `${base}/api/health/ready` });
    });

    it('records a database outage with the process alive and keeps nothing of the response body', async () => {
        mode = 'database';
        const sample = await run();
        expect(sample).toMatchObject({ status: 'interrupted', cause: 'database', readyStatus: 503, liveStatus: 200 });
        expect(JSON.stringify(sample)).not.toContain('hunter2');
    });

    it('tells a service that does not answer from a monitor without network', async () => {
        mode = 'hang';
        expect(await run()).toMatchObject({ status: 'monitor', cause: 'monitor_network', readyStatus: 'timeout' });
        const control = createServer((_req, res) => void res.writeHead(204).end());
        await new Promise<void>((resolve) => control.listen(0, '127.0.0.1', resolve));
        try {
            const url = `http://127.0.0.1:${(control.address() as AddressInfo).port}/`;
            expect(await run({ controlUrl: url })).toMatchObject({ status: 'interrupted', cause: 'service_unreachable' });
        } finally {
            control.close();
        }
    });
});
