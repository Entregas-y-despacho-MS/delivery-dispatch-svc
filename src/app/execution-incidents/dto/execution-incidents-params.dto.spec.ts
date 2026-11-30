import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { describe, expect, it } from 'vitest';
import { ExecutionIncidentsParamsDto } from './execution-incidents-params.dto.js';

async function check(query: Record<string, unknown>) {
    const dto = plainToInstance(ExecutionIncidentsParamsDto, query);
    const errors = await validate(dto);
    return { dto, messages: errors.flatMap((error) => Object.values(error.constraints ?? {})) };
}

describe('ExecutionIncidentsParamsDto', () => {
    const valid = { from: '2026-11-01', to: '2026-11-30' };

    it('accepts only the dates, with the default page, and every filter combined', async () => {
        const minimal = await check(valid);
        expect(minimal.messages).toEqual([]);
        expect([minimal.dto.page, minimal.dto.limit]).toEqual([1, 10]);
        const all = await check({ ...valid, timeZone: 'America/La_Paz', zoneId: '3', causalClass: 'VEHICLE', severity: 'High', countsAsAttempt: 'false', order: 'ASC', page: '2', limit: '50' });
        expect(all.messages).toEqual([]);
        expect(all.dto).toMatchObject({ zoneId: 3, causalClass: 'vehicle', severity: 'high', countsAsAttempt: false, order: 'asc', page: 2, limit: 50 });
    });

    it('requires `from` and `to` in YYYY-MM-DD', async () => {
        expect((await check({ to: valid.to })).messages).not.toEqual([]);
        expect((await check({ ...valid, to: '30-11-2026' })).messages).toContain("The 'to' parameter must be a valid date in YYYY-MM-DD format.");
    });

    it('accepts only America/La_Paz as time zone', async () => {
        expect((await check({ ...valid, timeZone: 'UTC' })).messages).toContain("The 'timeZone' parameter must be America/La_Paz.");
    });

    it('rejects a cause, severity, zone, order or page size outside the allowed values', async () => {
        expect((await check({ ...valid, causalClass: 'weather' })).messages).toContain("The 'causalClass' parameter must be one of: customer, dispatch, vehicle, product, other.");
        expect((await check({ ...valid, severity: 'medium' })).messages).toContain("The 'severity' parameter must be one of: low, high.");
        expect((await check({ ...valid, zoneId: '0' })).messages).toContain("The 'zoneId' parameter must be >= 1.");
        expect((await check({ ...valid, zoneId: '2147483648' })).messages).not.toEqual([]);
        expect((await check({ ...valid, order: 'sideways' })).messages).toContain("The 'order' parameter must be one of: asc, desc.");
        expect((await check({ ...valid, limit: '101' })).messages).toContain("The 'limit' parameter must be <= 100.");
    });

    it('a countsAsAttempt that is not true or false makes the transform throw (the 400 itself is in the e2e)', async () => {
        await expect(async () => plainToInstance(ExecutionIncidentsParamsDto, { ...valid, countsAsAttempt: 'maybe' })).rejects.toThrow();
    });
});
