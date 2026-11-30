import { describe, expect, it, vi } from 'vitest';
import { DeliveryZoneNotFoundException } from '../../../modules/catalog/delivery-zones/exceptions/index.js';
import { todayInOperatingTimeZone } from '../../../modules/dispatch/dispatches/utils/operating-date.util.js';
import { RoleEnum } from '../../../shared/enums/index.js';
import type { AuthUser } from '../../auth/strategies/jwt.strategy.js';
import type { KpiDefinition, KpiRule } from '../domain/kpi-rule.js';
import { KpiBetterDirection } from '../domain/kpi-status.js';
import type { CreateKpiRuleVersionDto, RetireKpiRuleDto } from '../dto/kpi-rule-write.dto.js';
import {
    InvalidKpiRuleAlertException, InvalidKpiRuleDateException, InvalidKpiRuleLimitsException, InvalidKpiRuleScopeException,
    KpiNotFoundException, KpiRuleEditNotAllowedException, KpiRuleNotFoundException,
} from '../exceptions/index.js';
import { KpiRuleEditingService } from './kpi-rule-editing.service.js';

const HIGHER: KpiDefinition = { kpiId: 1, code: 'delivery_promise_compliance', name: 'x', betterDirection: KpiBetterDirection.HIGHER, unit: 'percent' };
const TODAY = todayInOperatingTimeZone();
const LATER = '2999-01-01';

const user = (role: RoleEnum, id = 10): AuthUser => ({ id, username: `u${id}`, roleId: 1, role }) as AuthUser;
const dto = (overrides: Partial<CreateKpiRuleVersionDto> = {}): CreateKpiRuleVersionDto =>
    ({ targetValue: 90, criticalValue: 80, minSample: 10, evaluationWindowDays: 30, changeReason: 'Línea base', validFrom: TODAY, ...overrides }) as CreateKpiRuleVersionDto;
const open = (overrides: Partial<KpiRule> = {}): KpiRule => ({
    ruleVersionId: 3, deliveryZoneId: null, targetValue: 85, criticalValue: 75, minSample: 10, evaluationWindowDays: 30, alertCountThreshold: null,
    alertWindowDays: null, changeReason: 'x', exceptionJustification: null, validFrom: '2026-01-01', validTo: null, ...overrides,
});

function build(opts: { kpi?: KpiDefinition | null; grant?: boolean; openRule?: KpiRule | null; zoneExists?: boolean } = {}) {
    const reads = { findKpiByCode: vi.fn().mockResolvedValue(opts.kpi === undefined ? HIGHER : opts.kpi) };
    const writes = {
        hasActiveEditorGrant: vi.fn().mockResolvedValue(opts.grant ?? false),
        zoneExists: vi.fn().mockResolvedValue(opts.zoneExists ?? true),
        findOpenRule: vi.fn().mockResolvedValue(opts.openRule ?? null),
        insertVersion: vi.fn().mockResolvedValue(77),
        findRuleById: vi.fn().mockResolvedValue(open({ ruleVersionId: 77 })),
        closeOpenRule: vi.fn().mockResolvedValue(3),
    };
    const counters = { for: vi.fn((code: string) => (code === 'pickup_appointment_compliance' ? { supportsZone: false } : code === HIGHER.code ? { supportsZone: true } : null)) };
    return { reads, writes, counters, service: new KpiRuleEditingService(reads as never, writes as never, counters as never) };
}

describe('who may edit', () => {
    it('lets the administrator and root edit any indicator without a permission row', async () => {
        for (const role of [RoleEnum.ADMIN, RoleEnum.ROOT]) {
            const { writes, service } = build();
            await expect(service.createVersion(HIGHER.code, dto(), user(role))).resolves.toMatchObject({ ruleVersionId: 77 });
            expect(writes.hasActiveEditorGrant).not.toHaveBeenCalled();
        }
    });

    it('lets a coordinator or supervisor edit only with a permission in force for that indicator', async () => {
        for (const role of [RoleEnum.COORDINATOR, RoleEnum.SUPERVISOR]) {
            const { writes, service } = build({ grant: true });
            await expect(service.createVersion(HIGHER.code, dto(), user(role, 22))).resolves.toBeDefined();
            expect(writes.hasActiveEditorGrant).toHaveBeenCalledWith(22, HIGHER.code);
        }
    });

    it('denies a coordinator or supervisor without permission, before reading or writing anything', async () => {
        for (const role of [RoleEnum.COORDINATOR, RoleEnum.SUPERVISOR]) {
            const { reads, writes, service } = build({ grant: false });
            await expect(service.createVersion(HIGHER.code, dto(), user(role))).rejects.toBeInstanceOf(KpiRuleEditNotAllowedException);
            await expect(service.retire(HIGHER.code, { validTo: LATER, reason: 'x' } as RetireKpiRuleDto, user(role))).rejects.toBeInstanceOf(KpiRuleEditNotAllowedException);
            expect(reads.findKpiByCode).not.toHaveBeenCalled();
            expect(writes.insertVersion).not.toHaveBeenCalled();
            expect(writes.closeOpenRule).not.toHaveBeenCalled();
        }
    });

    it('says 403, not 404, to a non-admin who asks for a code that does not exist', async () => {
        const { service } = build({ kpi: null, grant: false });
        await expect(service.createVersion('nope', dto(), user(RoleEnum.COORDINATOR))).rejects.toBeInstanceOf(KpiRuleEditNotAllowedException);
    });

    it('says 404 to the administrator for a code that does not exist', async () => {
        const { service } = build({ kpi: null });
        await expect(service.createVersion('nope', dto(), user(RoleEnum.ADMIN))).rejects.toBeInstanceOf(KpiNotFoundException);
    });
});

describe('createVersion — validation', () => {
    const admin = user(RoleEnum.ADMIN);

    it('rejects a critical limit on the better side of the target and a percentage above 100', async () => {
        const { writes, service } = build();
        await expect(service.createVersion(HIGHER.code, dto({ targetValue: 80, criticalValue: 90 }), admin)).rejects.toBeInstanceOf(InvalidKpiRuleLimitsException);
        await expect(service.createVersion(HIGHER.code, dto({ targetValue: 101, criticalValue: 80 }), admin)).rejects.toBeInstanceOf(InvalidKpiRuleLimitsException);
        expect(writes.insertVersion).not.toHaveBeenCalled();
    });

    it('rejects half an alert, and an exception without justification or a global rule with one', async () => {
        const { service } = build();
        await expect(service.createVersion(HIGHER.code, dto({ alertCountThreshold: 3 }), admin)).rejects.toBeInstanceOf(InvalidKpiRuleAlertException);
        await expect(service.createVersion(HIGHER.code, dto({ deliveryZoneId: 4 }), admin)).rejects.toBeInstanceOf(InvalidKpiRuleScopeException);
        await expect(service.createVersion(HIGHER.code, dto({ exceptionJustification: 'algo' }), admin)).rejects.toBeInstanceOf(InvalidKpiRuleScopeException);
    });

    it('rejects a rule that starts in the past, and one that starts before the open version', async () => {
        const { service } = build({ openRule: open({ validFrom: '2999-02-01' }) });
        await expect(service.createVersion(HIGHER.code, dto({ validFrom: '2020-01-01' }), admin)).rejects.toBeInstanceOf(InvalidKpiRuleDateException);
        await expect(service.createVersion(HIGHER.code, dto({ validFrom: LATER }), admin)).rejects.toBeInstanceOf(InvalidKpiRuleDateException);
    });

    it('refuses an extra alert in a zone for an indicator whose events have no zone, and accepts it in the global rule', async () => {
        const pickups: KpiDefinition = { ...HIGHER, kpiId: 6, code: 'pickup_appointment_compliance' };
        const { writes, service } = build({ kpi: pickups });
        const zoned = dto({ deliveryZoneId: 4, exceptionJustification: 'Zona rural', alertCountThreshold: 3, alertWindowDays: 7 });
        await expect(service.createVersion(pickups.code, zoned, admin)).rejects.toBeInstanceOf(InvalidKpiRuleAlertException);
        expect(writes.insertVersion).not.toHaveBeenCalled();
        await expect(service.createVersion(pickups.code, dto({ alertCountThreshold: 3, alertWindowDays: 7 }), admin)).resolves.toBeDefined();
        await expect(service.createVersion(pickups.code, dto({ deliveryZoneId: 4, exceptionJustification: 'Zona rural' }), admin)).resolves.toBeDefined();
    });

    it('accepts an extra alert in a zone for an indicator with a zone, or one that has no counter yet', async () => {
        const zoned = dto({ deliveryZoneId: 4, exceptionJustification: 'Zona rural', alertCountThreshold: 3, alertWindowDays: 7 });
        await expect(build().service.createVersion(HIGHER.code, zoned, admin)).resolves.toBeDefined();
        await expect(build({ kpi: { ...HIGHER, code: 'rma_receipt_median_days' } }).service.createVersion('rma_receipt_median_days', zoned, admin)).resolves.toBeDefined();
    });

    it('is 404 for a zone that does not exist', async () => {
        const { service } = build({ zoneExists: false });
        await expect(service.createVersion(HIGHER.code, dto({ deliveryZoneId: 99, exceptionJustification: 'Zona rural' }), admin)).rejects.toBeInstanceOf(DeliveryZoneNotFoundException);
    });

    it('writes the version with the author, a null alert and a null zone when omitted', async () => {
        const { writes, service } = build();
        await service.createVersion(HIGHER.code, dto(), user(RoleEnum.ADMIN, 5));
        expect(writes.insertVersion).toHaveBeenCalledWith({
            kpiId: 1, deliveryZoneId: null, createdBy: 5, targetValue: 90, criticalValue: 80, minSample: 10, evaluationWindowDays: 30,
            alertCountThreshold: null, alertWindowDays: null, changeReason: 'Línea base', exceptionJustification: null, validFrom: TODAY,
        });
    });

    it('accepts a zone exception with its justification', async () => {
        const { writes, service } = build();
        await service.createVersion(HIGHER.code, dto({ deliveryZoneId: 4, exceptionJustification: 'Zona rural', alertCountThreshold: 3, alertWindowDays: 7 }), admin);
        expect(writes.insertVersion).toHaveBeenCalledWith(expect.objectContaining({ deliveryZoneId: 4, exceptionJustification: 'Zona rural', alertCountThreshold: 3, alertWindowDays: 7 }));
    });
});

describe('retire', () => {
    const admin = user(RoleEnum.ADMIN, 5);

    it('closes the open version from the day asked, with the author and the reason', async () => {
        const { writes, service } = build({ openRule: open() });
        const result = await service.retire(HIGHER.code, { validTo: LATER, reason: 'Se revisa la meta' } as RetireKpiRuleDto, admin);
        expect(writes.closeOpenRule).toHaveBeenCalledWith(HIGHER.code, null, LATER, 5, 'Se revisa la meta');
        expect(result).toEqual({ code: HIGHER.code, deliveryZoneId: null, ruleVersionId: 3, validTo: LATER });
    });

    it('rejects closing in the past or before the rule starts', async () => {
        const { service } = build({ openRule: open({ validFrom: '2999-06-01' }) });
        await expect(service.retire(HIGHER.code, { validTo: '2020-01-01', reason: 'x' } as RetireKpiRuleDto, admin)).rejects.toBeInstanceOf(InvalidKpiRuleDateException);
        await expect(service.retire(HIGHER.code, { validTo: LATER, reason: 'x' } as RetireKpiRuleDto, admin)).rejects.toBeInstanceOf(InvalidKpiRuleDateException);
    });

    it('is 404 when there is no open rule in that scope, or it was closed meanwhile', async () => {
        const none = build({ openRule: null });
        await expect(none.service.retire(HIGHER.code, { validTo: LATER, reason: 'x' } as RetireKpiRuleDto, admin)).rejects.toBeInstanceOf(KpiRuleNotFoundException);
        const raced = build({ openRule: open() });
        raced.writes.closeOpenRule.mockResolvedValue(null);
        await expect(raced.service.retire(HIGHER.code, { validTo: LATER, reason: 'x' } as RetireKpiRuleDto, admin)).rejects.toBeInstanceOf(KpiRuleNotFoundException);
    });
});
