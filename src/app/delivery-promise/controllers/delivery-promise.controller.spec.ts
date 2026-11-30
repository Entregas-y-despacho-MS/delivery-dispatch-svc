import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { RoleEnum } from '../../../shared/enums/role.enum.js';
import { ROLES_KEY } from '../../auth/decorators/roles.decorator.js';
import { DeliveryPromiseController } from './delivery-promise.controller.js';

function controller() {
    const otd = { getOtd: vi.fn().mockResolvedValue({ basis: 'promise' }) };
    const backlog = { getBacklog: vi.fn().mockResolvedValue({ empty: true }) };
    const series = { getTrend: vi.fn().mockResolvedValue({ points: [] }), getBreakdown: vi.fn().mockResolvedValue({ rows: [] }) };
    const cases = { getCases: vi.fn().mockResolvedValue({ data: [] }) };
    return { controller: new DeliveryPromiseController(otd as never, backlog as never, series as never, cases as never), otd, backlog, series, cases };
}

const RANGE = { from: '2026-11-01', to: '2026-11-30' };

describe('DeliveryPromiseController', () => {
    it('passes the filters and the basis of the request to the OTD service', async () => {
        const { controller: ctrl, otd } = controller();
        const params = { ...RANGE, zoneId: 3, basis: 'deliveredAt' } as never;
        await ctrl.getOtd(params);
        expect(otd.getOtd).toHaveBeenCalledWith(params, 'deliveredAt');
    });

    it('leaves the basis undefined when the request has none, so the service uses the cohort of promise', async () => {
        const { controller: ctrl, otd } = controller();
        await ctrl.getOtd(RANGE as never);
        expect(otd.getOtd.mock.calls[0][1]).toBeUndefined();
    });

    it('passes the filters and the granularity of the request to the trend', async () => {
        const { controller: ctrl, series } = controller();
        const params = { ...RANGE, granularity: 'week' } as never;
        await ctrl.getTrend(params);
        expect(series.getTrend).toHaveBeenCalledWith(params, 'week');
    });

    it('passes the filters and the dimension of the request to the breakdown', async () => {
        const { controller: ctrl, series } = controller();
        const params = { ...RANGE, by: 'zone' } as never;
        await ctrl.getBreakdown(params);
        expect(series.getBreakdown).toHaveBeenCalledWith(params, 'zone');
    });

    it('passes the filters, the outcome and the page of the request to the cases', async () => {
        const { controller: ctrl, cases } = controller();
        const params = { ...RANGE, outcome: 'late', page: 2, limit: 50 } as never;
        await ctrl.getCases(params);
        expect(cases.getCases).toHaveBeenCalledWith(params, 'late', 2, 50);
    });

    it('passes the filters and the size of the list to the backlog service', async () => {
        const { controller: ctrl, backlog } = controller();
        const params = { ...RANGE, overdueLimit: 20 } as never;
        await ctrl.getBacklog(params);
        expect(backlog.getBacklog).toHaveBeenCalledWith(params, 20);
    });

    it('opens the OTD to the coordinator and the supervisor (root passes every guard)', () => {
        for (const method of ['getOtd', 'getTrend', 'getBreakdown', 'getCases'] as const) {
            const roles = Reflect.getMetadata(ROLES_KEY, DeliveryPromiseController.prototype[method]) as string[];
            expect(roles, method).toEqual([RoleEnum.COORDINATOR, RoleEnum.SUPERVISOR]);
        }
    });

    it('keeps the backlog for the coordinator only', () => {
        const roles = Reflect.getMetadata(ROLES_KEY, DeliveryPromiseController.prototype.getBacklog) as string[];
        expect(roles).toEqual([RoleEnum.COORDINATOR]);
    });
});
