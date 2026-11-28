// ST-310.5: liveness and readiness of the service, which the availability probe reads.
//
// Boots the real AppModule against a real database. The outage is simulated by making the database ping fail, so the
// suite never stops a server that other suites may be using.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { TypeOrmHealthIndicator } from '@nestjs/terminus';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { HttpExceptionFilter } from '../src/shared/filters/index.js';

describe('health routes (ST-310.5)', () => {
    let app: INestApplication;

    const get = (path: string) => request(app.getHttpServer()).get(`/api${path}`);

    beforeAll(async () => {
        const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
        app = moduleRef.createNestApplication();
        app.setGlobalPrefix('api');
        app.useGlobalFilters(new HttpExceptionFilter());
        await app.init();
    });

    afterEach(() => vi.restoreAllMocks());

    afterAll(async () => {
        await app?.close();
    });

    it('liveness answers 200 without a token and checks no dependency', async () => {
        const res = await get('/health/live');
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ status: 'ok', info: {}, error: {}, details: {} });
    });

    it('readiness answers 200 without a token and checks only the database', async () => {
        const res = await get('/health/ready');
        expect(res.status).toBe(200);
        expect(res.body.status).toBe('ok');
        expect(Object.keys(res.body.details)).toEqual(['database']);
        expect(res.body.details.database.status).toBe('up');
    });

    it('keeps the general health route with its three checks', async () => {
        const res = await get('/health');
        expect(Object.keys(res.body.details).sort()).toEqual(['database', 'disk', 'memory_heap']);
    });

    it('with the database down, readiness fails and liveness keeps answering', async () => {
        // The indicator is a transient provider (one instance per consumer), so the spy goes on the class.
        vi.spyOn(TypeOrmHealthIndicator.prototype, 'pingCheck').mockResolvedValue({ database: { status: 'down' } });

        expect((await get('/health/live')).status).toBe(200);
        const ready = await get('/health/ready');
        expect(ready.status).toBe(503);
        // The global filter reshapes errors: the probe relies on the failed check staying named under `error`.
        expect(ready.body.error.database.status).toBe('down');
        expect(JSON.stringify(ready.body)).not.toMatch(/password|postgres:\/\//i);
    });
});
