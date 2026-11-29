import { describe, expect, it, vi } from 'vitest';
import type { EntityManager } from 'typeorm';
import { RejectedMessageException } from '../../../../plugins/messaging/exceptions/rejected-message.exception.js';
import type { RmaPickupRequestedData } from '../domain/rma-pickup-message.types.js';
import { RmaAuthorizationService, type AuthorizationCase } from './rma-authorization.service.js';

const AUTH_ID = '0199f8c0-0000-7000-8000-0000000000aa';
const data: RmaPickupRequestedData = {
    rmaId: 'RMA-1',
    authorizationRequestId: AUTH_ID,
    recordVersion: 1,
    updatedAt: '2026-11-03T14:00:00Z',
    approvedAt: '2026-11-03T13:00:00Z',
    warehouseId: 'WH-LPZ-01',
    contact: { name: 'Cliente Uno', phone: '77712345' },
    pickupAddress: { line: 'Av. Siempre Viva 123' },
    returnReason: 'Producto defectuoso',
};

const row = (overrides: Record<string, unknown> = {}) => ({
    delivery_complaint_case_id: 7,
    crm_case_id: 'CRM-9',
    case_version: 2,
    dispatch_id: 55,
    authorization_request_id: AUTH_ID,
    rma_id: null,
    authorization_status: null,
    authorization_record_version: null,
    ...overrides,
});

/** Routes each SQL by what it asks for: the case by request id, the case by RMA, and the pickup of the RMA. */
function setup(found: { byRequest?: object | null; byRma?: object | null; pickup?: boolean }) {
    const query = vi.fn(async (sql: string, _params?: unknown[]) => {
        if (sql.includes('WHERE authorization_request_id')) return found.byRequest ? [found.byRequest] : [];
        if (sql.includes('WHERE rma_id')) return found.byRma ? [found.byRma] : [];
        if (sql.includes('FROM dispatches d')) return found.pickup ? [{ '?column?': 1 }] : [];
        return [];
    });
    const record = vi.fn().mockResolvedValue({ messageId: 'm', recordVersion: 1 });
    const service = new RmaAuthorizationService({ record } as never);
    return { service, query, record, options: { manager: { query } as unknown as EntityManager } };
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
    const error = await promise.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RejectedMessageException);
    return (error as RejectedMessageException).reasonCode;
}

describe('RmaAuthorizationService.correlateApproval (ST-308.3)', () => {
    it('version 2 returns the case, locked, found by authorizationRequestId', async () => {
        const { service, query, options } = setup({ byRequest: row() });

        const found = await service.correlateApproval(2, data, options);

        expect(found).toMatchObject({ complaintId: 7, crmCaseId: 'CRM-9', caseVersion: 2, dispatchId: 55, rmaId: null, authorizationStatus: null });
        const [lock] = query.mock.calls.filter(([sql]) => String(sql).includes('WHERE authorization_request_id'));
        expect(String(lock[0])).toContain('FOR UPDATE');
        expect(lock[1]).toEqual([AUTH_ID]);
    });

    it('rejects an authorization request Dispatch does not know', async () => {
        const { service, options } = setup({ byRequest: null });

        expect(await codeOf(service.correlateApproval(2, data, options))).toBe('unknown_authorization');
    });

    it('rejects an approval for a request Inventory already rejected', async () => {
        const { service, options } = setup({ byRequest: row({ authorization_status: 'rejected', authorization_record_version: 1 }) });

        expect(await codeOf(service.correlateApproval(2, data, options))).toBe('authorization_already_rejected');
    });

    it('rejects a request already linked to another RMA', async () => {
        const { service, options } = setup({ byRequest: row({ rma_id: 'RMA-OTHER', authorization_status: 'approved' }) });

        expect(await codeOf(service.correlateApproval(2, data, options))).toBe('ambiguous_correlation');
    });

    it('rejects an RMA that already belongs to another case', async () => {
        const { service, options } = setup({ byRequest: row(), byRma: row({ delivery_complaint_case_id: 8, authorization_request_id: 'other' }) });

        expect(await codeOf(service.correlateApproval(2, data, options))).toBe('ambiguous_correlation');
    });

    it('rejects an RMA whose pickup already exists without a case', async () => {
        const { service, options } = setup({ byRequest: row(), pickup: true });

        expect(await codeOf(service.correlateApproval(2, data, options))).toBe('ambiguous_correlation');
    });

    it('accepts a later version of the RMA already linked to this same case', async () => {
        const { service, query, options } = setup({ byRequest: row({ rma_id: 'RMA-1', authorization_status: 'approved' }), pickup: true });

        const found = await service.correlateApproval(2, { ...data, recordVersion: 2 }, options);

        expect(found?.rmaId).toBe('RMA-1');
        // The RMA is already this case's: no further ownership checks are needed.
        expect(query.mock.calls.filter(([sql]) => String(sql).includes('WHERE rma_id'))).toHaveLength(0);
    });

    it('version 1 without a case is the legacy flow: nothing is correlated', async () => {
        const { service, options } = setup({ byRma: null });

        expect(await service.correlateApproval(1, { ...data, authorizationRequestId: undefined }, options)).toBeNull();
    });

    it('version 1 for an RMA that belongs to a complaint is rejected: it must come in version 2', async () => {
        const { service, options } = setup({ byRma: row({ rma_id: 'RMA-1', authorization_status: 'approved' }) });

        expect(await codeOf(service.correlateApproval(1, { ...data, authorizationRequestId: undefined }, options))).toBe('correlated_rma_requires_v2');
    });

    it('never associates a version 1 message to a complaint by heuristic', async () => {
        const { service, query, options } = setup({ byRequest: row() });

        await service.correlateApproval(1, { ...data, authorizationRequestId: undefined }, options);

        expect(query.mock.calls.filter(([sql]) => String(sql).includes('WHERE authorization_request_id'))).toHaveLength(0);
    });
});

describe('RmaAuthorizationService.recordApproval (ST-308.3)', () => {
    const complaint = (overrides: Partial<AuthorizationCase> = {}): AuthorizationCase => ({
        complaintId: 7,
        crmCaseId: 'CRM-9',
        caseVersion: 2,
        dispatchId: 55,
        authorizationRequestId: AUTH_ID,
        rmaId: null,
        authorizationStatus: null,
        authorizationReasonCode: null,
        authorizationRecordVersion: null,
        cancellationRequestId: null,
        ...overrides,
    });

    it('stores the RMA and the approval on the case and tells CRM in the same transaction', async () => {
        const { service, query, record, options } = setup({});

        await service.recordApproval(complaint(), data, 77, options);

        const [update] = query.mock.calls.filter(([sql]) => String(sql).includes('UPDATE delivery_complaint_cases'));
        expect(String(update[0])).toContain("authorization_status = 'approved'");
        expect(update[1]).toEqual([7, 'RMA-1', '2026-11-03T13:00:00Z']);
        expect(record).toHaveBeenCalledWith(
            options.manager,
            { complaintId: 7, crmCaseId: 'CRM-9', caseVersion: 2, dispatchId: 55 },
            'authorization_approved',
            new Date('2026-11-03T13:00:00Z'),
            { rmaId: 'RMA-1', pickupDispatchId: 77 },
        );
    });

    it.each(['approved', 'cancelled'] as const)('does nothing for a case already %s: a new version is not a new state of the complaint', async (status) => {
        const { service, query, record, options } = setup({});

        await service.recordApproval(complaint({ authorizationStatus: status, rmaId: 'RMA-1' }), data, 77, options);

        expect(query).not.toHaveBeenCalled();
        expect(record).not.toHaveBeenCalled();
    });
});
