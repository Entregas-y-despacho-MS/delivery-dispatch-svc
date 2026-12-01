import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { RoleEnum } from '../../../shared/enums/role.enum.js';
import { ROLES_KEY } from '../../auth/decorators/roles.decorator.js';
import { ExecutionIncidentsController } from './execution-incidents.controller.js';

function controller() {
    const service = { getReport: vi.fn().mockResolvedValue({ kpi: {} }) };
    return { controller: new ExecutionIncidentsController(service as never), service };
}

describe('ExecutionIncidentsController', () => {
    it('splits the filters from the page and passes them to the service, without the time zone', async () => {
        const { controller: ctrl, service } = controller();
        await ctrl.getReport({ from: '2026-11-01', to: '2026-11-30', timeZone: 'America/La_Paz', zoneId: 3, causalClass: 'vehicle', countsAsAttempt: false, page: 2, limit: 5, order: 'asc' } as never);
        expect(service.getReport).toHaveBeenCalledWith(
            { from: '2026-11-01', to: '2026-11-30', zoneId: 3, causalClass: 'vehicle', countsAsAttempt: false },
            { page: 2, limit: 5, order: 'asc' },
        );
    });

    it('rejects a reversed or too long range before touching the data', async () => {
        const { controller: ctrl, service } = controller();
        await expect(ctrl.getReport({ from: '2026-11-30', to: '2026-11-01' } as never)).rejects.toMatchObject({ response: { error: 'INVALID_DATE_RANGE' } });
        await expect(ctrl.getReport({ from: '2025-01-01', to: '2026-11-30' } as never)).rejects.toMatchObject({ response: { error: 'DATE_RANGE_TOO_LARGE' } });
        expect(service.getReport).not.toHaveBeenCalled();
    });

    it('is for the coordinator and the supervisor only (root passes every guard)', () => {
        const roles = Reflect.getMetadata(ROLES_KEY, ExecutionIncidentsController.prototype.getReport) as string[];
        expect(roles).toEqual([RoleEnum.COORDINATOR, RoleEnum.SUPERVISOR]);
    });
});
