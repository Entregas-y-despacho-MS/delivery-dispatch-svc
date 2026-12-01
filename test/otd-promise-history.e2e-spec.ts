// ST-383.2 — Real HTTP/PostgreSQL acceptance checks for the OTD by cohort of MEASURED promise (ES-383): GET /reports/otd,
// /reports/otd/trend, /reports/otd/breakdown and /reports/otd/cases. Every case below is one delivery with the promise history
// it would have in production (ST-383.1, `dispatch_promise_events`) and the class the rule gives it, worked out by hand:
// on time, late, open overdue, closed undelivered, or left out by a cancellation. The API must return exactly those figures,
// and the report, the trend, the breakdown and the case list must agree with each other on the same cohort.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module.js';
import { AppConfig } from '../src/config/services/app.config.js';
import { HttpExceptionFilter } from '../src/shared/filters/index.js';
import { hashPassword } from '../src/shared/utils/crypto.util.js';
import { insertPromiseHistory, promisedBefore, type PromisedWindow } from './helpers/promise-history.fixtures.js';
import { withEventPurge } from './helpers/purge-append-only-events.js';

type Actor = 'coordinator' | 'supervisor' | 'driver';
type Zone = 'ZA' | 'ZB' | 'ZC';
type Level = 'L1' | 'L2';

interface Case {
    n: number;
    note: string;
    status: string;
    zone: Zone;
    level: Level;
    /** The window the dispatch holds today. */
    window: [string, string];
    closedAt?: string;
    /** The promises the customer was given, in order; without it the current window was the only one. */
    history?: PromisedWindow[];
    /** Cancelled on this moment (a `cancelled` event of the history). */
    cancelledAt?: string;
    /** Notified to the customer but with no history: the case a migration could not rebuild. */
    noHistory?: boolean;
}

// Sept 2018: the past, so every promise has expired and no other suite writes there. Bolivia is UTC-4.
// Afternoon slot of day D: 14:00-16:00 = 18:00Z-20:00Z. Morning slot: 09:00-11:00 = 13:00Z-15:00Z.
const afternoon = (d: string): [string, string] => [`2018-09-${d}T18:00:00Z`, `2018-09-${d}T20:00:00Z`];
const morning = (d: string): [string, string] => [`2018-09-${d}T13:00:00Z`, `2018-09-${d}T15:00:00Z`];
const SEPT = { from: '2018-09-01', to: '2018-09-30' };
const OCT = { from: '2018-10-01', to: '2018-10-31' };
const NOV = { from: '2018-11-01', to: '2018-11-30' };

const CASES: Case[] = [
    { n: 1, note: 'on time: delivered inside the window', status: 'delivered', zone: 'ZA', level: 'L1', window: afternoon('10'), closedAt: '2018-09-10T19:00:00Z' },
    { n: 2, note: 'late: delivered one hour after the window', status: 'delivered', zone: 'ZA', level: 'L2', window: afternoon('10'), closedAt: '2018-09-10T21:00:00Z' },
    { n: 3, note: 'open overdue: still assigned, morning promise', status: 'assigned', zone: 'ZA', level: 'L1', window: morning('11') },
    { n: 4, note: 'closed undelivered: the attempt failed', status: 'not_delivered', zone: 'ZA', level: 'L1', window: afternoon('12'), closedAt: '2018-09-12T19:00:00Z' },
    {
        n: 5, note: 'promise changed BEFORE it expired: the new one rules, delivered inside it', status: 'delivered', zone: 'ZA', level: 'L1', window: afternoon('17'), closedAt: '2018-09-17T19:00:00Z',
        history: [{ window: afternoon('13'), at: '2018-09-01T12:00:00Z' }, { window: afternoon('17'), at: '2018-09-05T12:00:00Z', source: 'customer_reschedule', requestedBy: 'customer' }],
    },
    {
        n: 6, note: 'promise changed AFTER it expired: the expired one is still measured, so it is late although delivered inside the new window',
        status: 'delivered', zone: 'ZA', level: 'L2', window: afternoon('20'), closedAt: '2018-09-20T19:00:00Z',
        history: [{ window: afternoon('14'), at: '2018-09-01T12:00:00Z' }, { window: afternoon('20'), at: '2018-09-16T12:00:00Z', source: 'customer_reschedule', requestedBy: 'customer' }],
    },
    { n: 7, note: 'cancelled BEFORE the promise expired: left out', status: 'cancelled', zone: 'ZA', level: 'L1', window: afternoon('15'), closedAt: '2018-09-15T15:00:00Z', cancelledAt: '2018-09-15T15:00:00Z' },
    { n: 8, note: 'cancelled AFTER the promise expired: stays in the cohort, not on time', status: 'cancelled', zone: 'ZA', level: 'L1', window: afternoon('15'), closedAt: '2018-09-16T15:00:00Z', cancelledAt: '2018-09-16T15:00:00Z' },
    // Ends at 23:30 of Sept 18 in Bolivia (03:30Z of the 19th): it belongs to the 18th, not to the 19th UTC.
    { n: 9, note: 'time zone: the promise ends at 23:30 Bolivia time, 03:30Z of the next day', status: 'assigned', zone: 'ZA', level: 'L1', window: ['2018-09-19T01:00:00Z', '2018-09-19T03:30:00Z'] },
    { n: 10, note: 'another zone, on time, morning', status: 'delivered', zone: 'ZB', level: 'L1', window: morning('10'), closedAt: '2018-09-10T14:00:00Z' },
    { n: 11, note: 'October, zone ZC: delivered on time, with history', status: 'delivered', zone: 'ZC', level: 'L1', window: afternoon('10').map((t) => t.replace('2018-09', '2018-10')) as [string, string], closedAt: '2018-10-10T19:00:00Z' },
    { n: 12, note: 'October, zone ZC: notified delivery with NO promise history (cannot be measured)', status: 'assigned', zone: 'ZC', level: 'L1', window: afternoon('11').map((t) => t.replace('2018-09', '2018-10')) as [string, string], noHistory: true },
];

const inZone = (zone: Zone) => CASES.filter((c) => c.zone === zone);

describe('OTD by measured promise (e2e, ST-383.2)', () => {
    let app: INestApplication;
    let db: DataSource;
    let api: string;
    const tokens: Record<Actor, string> = { coordinator: '', supervisor: '', driver: '' };
    const run = Date.now().toString(36).toUpperCase();
    const prefix = `ST3832-${run}`;
    const usernames = (['coordinator', 'supervisor', 'driver'] as const).map((actor) => `e2e_st3832_${actor}_${run}`.toLowerCase());
    const ids = { zone: {} as Record<Zone, number>, level: {} as Record<Level, number>, dispatch: {} as Record<number, number> };

    const call = (path: string, query: Record<string, string | number>, actor: Actor | null = 'coordinator') => {
        const req = request(app.getHttpServer()).get(`/${api}/reports/otd${path}`).query(query);
        return actor ? req.set('Authorization', `Bearer ${tokens[actor]}`) : req;
    };
    const zone = (key: Zone) => ({ zoneId: ids.zone[key] });

    beforeAll(async () => {
        const moduleRef: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
        app = moduleRef.createNestApplication();
        api = app.get(AppConfig).apiPrefix;
        app.setGlobalPrefix(api);
        app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true, transformOptions: { enableImplicitConversion: false } }));
        app.useGlobalFilters(new HttpExceptionFilter());
        await app.init();
        db = moduleRef.get(DataSource);

        const hash = await hashPassword('E2eTest1234!');
        for (const [index, actor] of (['coordinator', 'supervisor', 'driver'] as const).entries()) {
            await db.query(
                `INSERT INTO users (role_id, full_name, username, password_hash, requires_pwd_change)
                 VALUES ((SELECT role_id FROM roles WHERE name = $1), $2, $3, $4, false)`,
                [actor, `ST-383.2 ${actor} ${run}`, usernames[index], hash],
            );
            const login = await request(app.getHttpServer()).post(`/${api}/auth/login`).send({ username: usernames[index], password: 'E2eTest1234!' });
            expect(login.status, `login ${actor}`).toBe(200);
            tokens[actor] = login.body.accessToken as string;
        }

        for (const key of ['ZA', 'ZB', 'ZC'] as const) {
            [{ delivery_zone_id: ids.zone[key] }] = await db.query(
                `INSERT INTO delivery_zones (code, name, estimated_time_min) VALUES ($1, $2, 60) RETURNING delivery_zone_id`,
                [`Z3832${run}${key}`.slice(0, 20), `E2E3832 ${run} ${key}`]);
        }
        for (const [key, priority] of [['L1', 3], ['L2', 4]] as const) {
            [{ service_level_id: ids.level[key] }] = await db.query(
                `INSERT INTO service_levels (name, target_time_min, priority_level, active) VALUES ($1, 240, $2, true) RETURNING service_level_id`,
                [`E2E3832 ${key} ${run}`, priority]);
        }

        for (const c of CASES) {
            const [{ dispatch_id }] = await db.query(
                `INSERT INTO dispatches (dispatch_type_id, dispatch_status_id, delivery_zone_id, service_level_id, source_order_ref, delivery_address,
                                         closed_at, scheduled_window_start, scheduled_window_end, promise_notified_at)
                 VALUES ((SELECT dispatch_type_id FROM dispatch_types WHERE name = 'delivery'),
                         (SELECT dispatch_status_id FROM dispatch_statuses WHERE name = $1),
                         $2, $3, $4, 'Dirección E2E ST-383.2', $5, $6, $7, $8) RETURNING dispatch_id`,
                [c.status, ids.zone[c.zone], ids.level[c.level], `${prefix}-${c.n}`, c.closedAt ?? null, c.window[0], c.window[1], c.noHistory ? '2018-10-01T12:00:00Z' : null],
            );
            ids.dispatch[c.n] = dispatch_id;
            if (c.noHistory) continue;
            const history = c.history ?? [{ window: c.window, at: promisedBefore(c.window[0]) }];
            await insertPromiseHistory(db, dispatch_id, history, c.cancelledAt ? { at: c.cancelledAt } : undefined);
        }
    });

    afterAll(async () => {
        if (db?.isInitialized) {
            await withEventPurge(db, { dispatchRefs: [`${prefix}%`], userNames: usernames }, async (manager) => {
                await manager.query(`DELETE FROM dispatches WHERE source_order_ref LIKE $1`, [`${prefix}%`]);
                await manager.query(`DELETE FROM service_levels WHERE service_level_id = ANY($1::int[])`, [Object.values(ids.level)]);
                await manager.query(`DELETE FROM delivery_zones WHERE delivery_zone_id = ANY($1::int[])`, [Object.values(ids.zone)]);
                await manager.query(`DELETE FROM users WHERE username = ANY($1::text[])`, [usernames]);
            });
        }
        await app?.close();
    });

    describe('GET /reports/otd — the rate, with the classes that never overlap', () => {
        it('gives the figures of the reference table for zone ZA: on time 1 and 5, late 2 and 6, open 3 and 9, closed undelivered 4 and 8, left out 7', async () => {
            const res = await call('', { ...SEPT, ...zone('ZA') });
            expect(res.status).toBe(200);
            expect(res.body).toMatchObject({ basis: 'promise', ruleVersion: 'otd-promise-v1', dateBasis: 'promise_window_end', timeZone: 'America/La_Paz', nd: null, empty: false });
            expect(res.body.promise).toEqual({ breakdown: { onTime: 2, late: 2, openOverdue: 2, closedUndelivered: 2 }, replacedAfterExpiryCount: 1, reconstructedCount: 0, unmeasurableCount: 0 });
            expect(res.body.metrics).toMatchObject({ numerator: 2, denominator: 8, n: 8, percentage: 25, notOnTimeCount: 6, excludedCancellations: { count: 1, reason: 'cancelled_before_promise_expired' } });
            expect(res.body.asOf).toEqual(expect.any(String));
        });

        it('an open overdue delivery stays in the denominator and counts as a miss', async () => {
            const res = await call('', { from: '2018-09-11', to: '2018-09-11', ...zone('ZA') });
            expect(res.body.metrics).toMatchObject({ numerator: 0, denominator: 1, percentage: 0 });
            expect(res.body.promise.breakdown).toMatchObject({ openOverdue: 1 });
        });

        it('a promise changed BEFORE it expired is measured by the new one; AFTER it expired, by the expired one (late although delivered inside the new window)', async () => {
            const before = await call('', { from: '2018-09-17', to: '2018-09-17', ...zone('ZA') });
            expect(before.body.promise.breakdown).toMatchObject({ onTime: 1, late: 0 });
            expect(before.body.promise.replacedAfterExpiryCount).toBe(0);

            const kept = await call('', { from: '2018-09-14', to: '2018-09-14', ...zone('ZA') });
            expect(kept.body.promise.breakdown).toMatchObject({ onTime: 0, late: 1 });
            expect(kept.body.promise.replacedAfterExpiryCount).toBe(1);
            const moved = await call('', { from: '2018-09-20', to: '2018-09-20', ...zone('ZA') });
            expect(moved.body.metrics.denominator).toBe(0); // the new window of 6 is not a promise to measure: its first one was
        });

        it('a cancellation BEFORE the promise expired leaves the delivery out; one AFTER it does not', async () => {
            const day = await call('', { from: '2018-09-15', to: '2018-09-15', ...zone('ZA') });
            expect(day.body.metrics).toMatchObject({ denominator: 1, excludedCancellations: { count: 1 } });
            expect(day.body.promise.breakdown).toMatchObject({ closedUndelivered: 1 });
        });

        it('places a promise by the Bolivia day: 23:30 of the 18th is in the 18th, not in the 19th', async () => {
            const inDay = await call('', { from: '2018-09-18', to: '2018-09-18', ...zone('ZA') });
            const nextDay = await call('', { from: '2018-09-19', to: '2018-09-19', ...zone('ZA') });
            expect(inDay.body.promise.breakdown.openOverdue).toBe(1);
            expect(nextDay.body.metrics.denominator).toBe(0);
        });

        it('filters by service level and by current status', async () => {
            const level = await call('', { ...SEPT, ...zone('ZA'), serviceLevelId: ids.level.L2 });
            expect(level.body.promise.breakdown).toEqual({ onTime: 0, late: 2, openOverdue: 0, closedUndelivered: 0 });
            const status = await call('', { ...SEPT, ...zone('ZA'), status: 'assigned' });
            expect(status.body.promise.breakdown).toEqual({ onTime: 0, late: 0, openOverdue: 2, closedUndelivered: 0 });
        });

        it('is N/D with its cause, never 0, when nothing is left to measure', async () => {
            const res = await call('', { ...NOV, ...zone('ZC') });
            expect(res.status).toBe(200);
            expect(res.body).toMatchObject({ empty: true, nd: { reason: 'no_valid_cohort' }, metrics: { denominator: 0, percentage: null } });
        });

        it('is N/D when notified deliveries of the range have no promise history, with the counts still shown', async () => {
            const res = await call('', { ...OCT, ...zone('ZC') });
            expect(res.body.nd).toEqual({ reason: 'history_coverage_incomplete' });
            expect(res.body.metrics).toMatchObject({ numerator: 1, denominator: 1, percentage: null });
            expect(res.body.promise.unmeasurableCount).toBe(1);
        });

        it('keeps the punctuality by closing time (basis=deliveredAt) as its own rate with its own rule version', async () => {
            const res = await call('', { ...SEPT, ...zone('ZA'), basis: 'deliveredAt' });
            expect(res.body).toMatchObject({ basis: 'deliveredAt', dateBasis: 'closed_at', ruleVersion: 'otd-delivered-at-v1', promise: null, nd: null });
        });
    });

    describe('GET /reports/otd/trend', () => {
        it('lists every day up to the end of the range, the ones with nothing as N/D points, and its points add up to the total', async () => {
            const res = await call('/trend', { ...SEPT, ...zone('ZA') });
            expect(res.status).toBe(200);
            expect(res.body.points).toHaveLength(30);
            const at = (period: string) => res.body.points.find((p: { period: string }) => p.period === period);
            expect(at('2018-09-10')).toMatchObject({ onTime: 1, late: 1, denominator: 2, percentage: 50, nd: null });
            expect(at('2018-09-11')).toMatchObject({ openOverdue: 1, percentage: 0 });
            expect(at('2018-09-14')).toMatchObject({ late: 1 });
            expect(at('2018-09-15')).toMatchObject({ closedUndelivered: 1, excludedCancellations: 1 });
            expect(at('2018-09-18')).toMatchObject({ openOverdue: 1 });
            expect(at('2018-09-02')).toMatchObject({ denominator: 0, percentage: null, nd: { reason: 'no_valid_cohort' } });
            const sum = (key: string) => res.body.points.reduce((acc: number, p: Record<string, number>) => acc + p[key], 0);
            for (const key of ['onTime', 'late', 'openOverdue', 'closedUndelivered', 'excludedCancellations', 'denominator']) expect(sum(key), key).toBe(res.body.total[key]);
            expect(res.body.total).toMatchObject({ onTime: 2, denominator: 8, percentage: 25 });
        });

        it('groups by week, named by their Monday', async () => {
            const res = await call('/trend', { ...SEPT, ...zone('ZA'), granularity: 'week' });
            const byPeriod = Object.fromEntries(res.body.points.map((p: { period: string }) => [p.period, p]));
            expect(res.body.points.map((p: { period: string }) => p.period)).toEqual(['2018-08-27', '2018-09-03', '2018-09-10', '2018-09-17', '2018-09-24']);
            expect(byPeriod['2018-09-10']).toMatchObject({ onTime: 1, late: 2, openOverdue: 1, closedUndelivered: 2, excludedCancellations: 1, denominator: 6 });
            expect(byPeriod['2018-09-17']).toMatchObject({ onTime: 1, openOverdue: 1, denominator: 2, percentage: 50 });
        });

        it('makes every point N/D when the range has deliveries with no history', async () => {
            const res = await call('/trend', { ...OCT, ...zone('ZC') });
            expect(res.body).toMatchObject({ unmeasurableCount: 1, nd: { reason: 'history_coverage_incomplete' } });
            expect(res.body.points.find((p: { period: string }) => p.period === '2018-10-10')).toMatchObject({ onTime: 1, percentage: null, nd: { reason: 'history_coverage_incomplete' } });
        });
    });

    describe('GET /reports/otd/breakdown', () => {
        const rows = (res: { body: { rows: Array<Record<string, unknown>> } }, key: string) => res.body.rows.find((row) => row.key === key);

        it('splits by shift, derived from the Bolivia hour the promise starts', async () => {
            const res = await call('/breakdown', { ...SEPT, ...zone('ZA'), by: 'shift' });
            expect(res.status).toBe(200);
            expect(res.body.rows.map((r: { key: string }) => r.key)).toEqual(['morning', 'afternoon']);
            expect(rows(res, 'morning')).toMatchObject({ openOverdue: 1, denominator: 1, percentage: 0 });
            expect(rows(res, 'afternoon')).toMatchObject({ onTime: 2, late: 2, openOverdue: 1, closedUndelivered: 2, excludedCancellations: 1, denominator: 7, percentage: 28.6 });
        });

        it('splits by service level and by zone, and the rows add up to the total, which is the figure of the report', async () => {
            const level = await call('/breakdown', { ...SEPT, ...zone('ZA'), by: 'serviceLevel' });
            expect(rows(level, String(ids.level.L2))).toMatchObject({ late: 2, denominator: 2, percentage: 0, label: `E2E3832 L2 ${run}` });
            expect(rows(level, String(ids.level.L1))).toMatchObject({ onTime: 2, openOverdue: 2, closedUndelivered: 2, excludedCancellations: 1, denominator: 6, percentage: 33.3 });

            const byZone = await call('/breakdown', { ...SEPT, by: 'zone' });
            expect(rows(byZone, String(ids.zone.ZA))).toMatchObject({ denominator: 8, percentage: 25, label: `E2E3832 ${run} ZA` });
            expect(rows(byZone, String(ids.zone.ZB))).toMatchObject({ onTime: 1, denominator: 1, percentage: 100 });
            const report = await call('', { ...SEPT });
            expect(byZone.body.total).toMatchObject({ onTime: report.body.metrics.numerator, denominator: report.body.metrics.denominator, percentage: report.body.metrics.percentage });
        });

        it('splits by date', async () => {
            const res = await call('/breakdown', { ...SEPT, ...zone('ZA'), by: 'date' });
            expect(res.body.rows.map((r: { key: string }) => r.key)).toEqual(['2018-09-10', '2018-09-11', '2018-09-12', '2018-09-14', '2018-09-15', '2018-09-17', '2018-09-18']);
        });
    });

    describe('GET /reports/otd/cases', () => {
        it('lists the cohort of the rate, the oldest expired promise first, with the promise that was measured', async () => {
            const res = await call('/cases', { ...SEPT, ...zone('ZA') });
            expect(res.status).toBe(200);
            expect(res.body.meta).toEqual({ page: 1, limit: 10, pages: 1, total: 8 });
            // By the end of the measured promise: 1 and 2 (10th), 3 (11th), 4 (12th), 6 (14th: its expired promise), 8 (15th), 5 (17th), 9 (18th Bolivia, 19th UTC).
            expect(res.body.data.map((c: { dispatchId: number }) => c.dispatchId)).toEqual([1, 2, 3, 4, 6, 8, 5, 9].map((n) => ids.dispatch[n]));
            expect(res.body.data.map((c: { outcome: string }) => c.outcome)).toEqual(['on_time', 'late', 'open_overdue', 'closed_undelivered', 'late', 'closed_undelivered', 'on_time', 'open_overdue']);
        });

        it('shows why a delivered case is late: the expired promise, changed after it expired', async () => {
            const res = await call('/cases', { ...SEPT, ...zone('ZA'), outcome: 'late' });
            const six = res.body.data.find((c: { dispatchId: number }) => c.dispatchId === ids.dispatch[6]);
            expect(six).toMatchObject({
                outcome: 'late',
                status: 'delivered',
                shift: 'afternoon',
                promise: { windowStart: '2018-09-14T18:00:00.000Z', windowEnd: '2018-09-14T20:00:00.000Z', source: 'approval', promiseCount: 2, replacedAfterExpiry: true, reconstructed: false },
                cancellation: null,
            });
            expect(six.minutesOverdue).toBeGreaterThan(0);
            const two = res.body.data.find((c: { dispatchId: number }) => c.dispatchId === ids.dispatch[2]);
            expect(two).toMatchObject({ minutesOverdue: 60, zoneName: `E2E3832 ${run} ZA`, serviceLevelName: `E2E3832 L2 ${run}`, trackingCode: null });
        });

        it('lists apart the cancellations that left the cohort, with when and by which operation', async () => {
            const res = await call('/cases', { ...SEPT, ...zone('ZA'), outcome: 'excluded_by_cancellation' });
            expect(res.body.meta.total).toBe(1);
            expect(res.body.data[0]).toMatchObject({
                dispatchId: ids.dispatch[7],
                outcome: 'excluded_by_cancellation',
                cancellation: { cancelledAt: '2018-09-15T15:00:00.000Z', source: 'coordinator_cancellation', requestedBy: null },
            });
        });

        it('lists an open overdue case with no closing time and the minutes past its promise', async () => {
            const res = await call('/cases', { ...SEPT, ...zone('ZA'), outcome: 'open_overdue' });
            expect(res.body.data).toHaveLength(2);
            for (const c of res.body.data) expect(c).toMatchObject({ closedAt: null, status: 'assigned' });
            expect(res.body.data[0].minutesOverdue).toBeGreaterThan(60 * 24 * 365); // from 2018
        });

        it('pages, and the case counts per outcome are the figures of the report', async () => {
            const page2 = await call('/cases', { ...SEPT, ...zone('ZA'), limit: 3, page: 2 });
            expect(page2.body.meta).toEqual({ page: 2, limit: 3, pages: 3, total: 8 });
            expect(page2.body.data).toHaveLength(3);
            const past = await call('/cases', { ...SEPT, ...zone('ZA'), limit: 3, page: 9 });
            expect(past.status).toBe(200);
            expect(past.body.data).toEqual([]);

            const report = await call('', { ...SEPT, ...zone('ZA') });
            for (const [outcome, key] of [['on_time', 'onTime'], ['late', 'late'], ['open_overdue', 'openOverdue'], ['closed_undelivered', 'closedUndelivered']] as const) {
                const cases = await call('/cases', { ...SEPT, ...zone('ZA'), outcome });
                expect(cases.body.meta.total, outcome).toBe(report.body.promise.breakdown[key]);
            }
        });

        it('says nothing and does not fail when no case matches', async () => {
            const res = await call('/cases', { ...NOV, ...zone('ZC') });
            expect(res.status).toBe(200);
            expect(res.body).toMatchObject({ data: [], meta: { total: 0, pages: 0 } });
        });
    });

    describe('roles and invalid requests', () => {
        it.each(['', '/trend', '/breakdown?by=zone', '/cases'])('401 without a token, 403 for the driver, 200 for the coordinator and the supervisor (%s)', async (path) => {
            const [route, query] = path.split('?');
            const params = { ...SEPT, ...(query ? Object.fromEntries(new URLSearchParams(query)) : {}) };
            expect((await call(route, params, null)).status).toBe(401);
            expect((await call(route, params, 'driver')).status).toBe(403);
            expect((await call(route, params, 'coordinator')).status).toBe(200);
            expect((await call(route, params, 'supervisor')).status).toBe(200);
        });

        it.each([
            ['/trend', 'a granularity outside the list', { ...SEPT, granularity: 'month' }, "The 'granularity' parameter must be one of: day, week."],
            ['/breakdown', 'a missing dimension', { ...SEPT }, "The 'by' parameter must be one of: date, zone, shift, serviceLevel."],
            ['/breakdown', 'a dimension outside the list', { ...SEPT, by: 'driver' }, "The 'by' parameter must be one of: date, zone, shift, serviceLevel."],
            ['/cases', 'an outcome outside the list', { ...SEPT, outcome: 'lost' }, "The 'outcome' parameter must be one of:"],
            ['/cases', 'a page size above 100', { ...SEPT, limit: 101 }, "The 'limit' parameter must be <= 100."],
            ['/cases', 'a page of 0', { ...SEPT, page: 0 }, "The 'page' parameter must be >= 1."],
        ])('%s rejects %s with 400', async (path, _name, query, message) => {
            const res = await call(path, query as Record<string, string | number>);
            expect(res.status).toBe(400);
            expect(JSON.stringify(res.body.message)).toContain(message);
        });

        it.each(['/trend', '/breakdown?by=zone', '/cases'])('rejects a `from` after the `to` and a range of more than 366 days (%s)', async (path) => {
            const [route, query] = path.split('?');
            const extra = query ? Object.fromEntries(new URLSearchParams(query)) : {};
            const inverted = await call(route, { from: '2018-09-30', to: '2018-09-01', ...extra });
            expect(inverted.status).toBe(400);
            expect(inverted.body.error).toBe('INVALID_DATE_RANGE');
            const tooLarge = await call(route, { from: '2017-01-01', to: '2018-01-02', ...extra });
            expect(tooLarge.status).toBe(400);
            expect(tooLarge.body.error).toBe('DATE_RANGE_TOO_LARGE');
        });
    });
});
