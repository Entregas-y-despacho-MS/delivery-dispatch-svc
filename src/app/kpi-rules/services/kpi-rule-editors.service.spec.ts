import { describe, expect, it, vi } from 'vitest';
import { QueryFailedError } from 'typeorm';
import { RoleEnum } from '../../../shared/enums/index.js';
import type { AuthUser } from '../../auth/strategies/jwt.strategy.js';
import {
    InvalidKpiRuleEditorException, KpiNotFoundException, KpiRuleEditorAlreadyExistsException, KpiRuleEditorAlreadyRevokedException, KpiRuleEditorNotFoundException,
} from '../exceptions/index.js';
import { KpiRuleEditorsService } from './kpi-rule-editors.service.js';

const admin = { id: 1, username: 'admin', roleId: 1, role: RoleEnum.ADMIN } as AuthUser;
const EDITOR = { id: 9, kpiCode: 'delivery_promise_compliance' };

function build(opts: { kpi?: object | null; candidate?: { userId: number; role: string; active: boolean } | null; editor?: object | null; revoked?: boolean } = {}) {
    const reads = { findKpiByCode: vi.fn().mockResolvedValue(opts.kpi === undefined ? { kpiId: 1, code: EDITOR.kpiCode } : opts.kpi) };
    const writes = {
        findEditorCandidate: vi.fn().mockResolvedValue(opts.candidate === undefined ? { userId: 7, role: RoleEnum.COORDINATOR, active: true } : opts.candidate),
        insertEditor: vi.fn().mockResolvedValue(9),
        findEditorById: vi.fn().mockResolvedValue(opts.editor === undefined ? EDITOR : opts.editor),
        findEditors: vi.fn().mockResolvedValue([EDITOR]),
        findGrantedCodes: vi.fn().mockResolvedValue(['execution_incident_rate']),
        revokeEditor: vi.fn().mockResolvedValue(opts.revoked ?? true),
    };
    return { reads, writes, service: new KpiRuleEditorsService(reads as never, writes as never) };
}

describe('grant', () => {
    it('grants an active coordinator or supervisor, with the author and the reason', async () => {
        for (const role of [RoleEnum.COORDINATOR, RoleEnum.SUPERVISOR]) {
            const { writes, service } = build({ candidate: { userId: 7, role, active: true } });
            await expect(service.grant({ kpiCode: EDITOR.kpiCode, userId: 7, reason: 'Responsable del indicador' }, admin)).resolves.toBe(EDITOR);
            expect(writes.insertEditor).toHaveBeenCalledWith(1, 7, 1, 'Responsable del indicador');
        }
    });

    it('refuses an administrator, root, a driver, an inactive or a missing user', async () => {
        for (const candidate of [
            { userId: 7, role: RoleEnum.ADMIN, active: true }, { userId: 7, role: RoleEnum.ROOT, active: true },
            { userId: 7, role: RoleEnum.DRIVER, active: true }, { userId: 7, role: RoleEnum.COORDINATOR, active: false }, null,
        ]) {
            const { writes, service } = build({ candidate });
            await expect(service.grant({ kpiCode: EDITOR.kpiCode, userId: 7, reason: 'x' }, admin)).rejects.toBeInstanceOf(InvalidKpiRuleEditorException);
            expect(writes.insertEditor).not.toHaveBeenCalled();
        }
    });

    it('is 404 for an unknown indicator', async () => {
        const { service } = build({ kpi: null });
        await expect(service.grant({ kpiCode: 'nope', userId: 7, reason: 'x' }, admin)).rejects.toBeInstanceOf(KpiNotFoundException);
    });

    it('is 409 when a concurrent grant took the unique index', async () => {
        const { writes, service } = build();
        writes.insertEditor.mockRejectedValue(new QueryFailedError('INSERT', [], Object.assign(new Error('dup'), { code: '23505' })));
        await expect(service.grant({ kpiCode: EDITOR.kpiCode, userId: 7, reason: 'x' }, admin)).rejects.toBeInstanceOf(KpiRuleEditorAlreadyExistsException);
    });

    it('lets any other error through', async () => {
        const { writes, service } = build();
        writes.insertEditor.mockRejectedValue(new Error('boom'));
        await expect(service.grant({ kpiCode: EDITOR.kpiCode, userId: 7, reason: 'x' }, admin)).rejects.toThrow('boom');
    });
});

describe('revoke', () => {
    it('revokes a permission in force and returns it', async () => {
        const { writes, service } = build();
        await expect(service.revoke(9, { reason: 'Ya no es responsable' }, admin)).resolves.toBe(EDITOR);
        expect(writes.revokeEditor).toHaveBeenCalledWith(9, 1, 'Ya no es responsable');
    });

    it('is 404 when it does not exist and 409 when it was already revoked', async () => {
        await expect(build({ revoked: false, editor: null }).service.revoke(9, { reason: 'x' }, admin)).rejects.toBeInstanceOf(KpiRuleEditorNotFoundException);
        await expect(build({ revoked: false }).service.revoke(9, { reason: 'x' }, admin)).rejects.toBeInstanceOf(KpiRuleEditorAlreadyRevokedException);
    });
});

describe('list and my permissions', () => {
    it('lists the permissions in force by default', async () => {
        const { writes, service } = build();
        await service.list({});
        expect(writes.findEditors).toHaveBeenCalledWith({ kpiCode: null, userId: null, includeRevoked: false });
    });

    it('tells the administrator and root they edit everything, and the others which indicators they were granted', async () => {
        const { service } = build();
        for (const role of [RoleEnum.ADMIN, RoleEnum.ROOT]) await expect(service.myPermissions({ ...admin, role })).resolves.toEqual({ canEditAll: true, kpiCodes: [] });
        await expect(service.myPermissions({ ...admin, id: 4, role: RoleEnum.SUPERVISOR })).resolves.toEqual({ canEditAll: false, kpiCodes: ['execution_incident_rate'] });
    });
});
