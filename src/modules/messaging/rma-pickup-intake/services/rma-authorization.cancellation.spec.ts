import { describe, expect, it, vi } from 'vitest';
import type { EntityManager } from 'typeorm';
import { RejectedMessageException } from '../../../../plugins/messaging/exceptions/rejected-message.exception.js';
import type { RmaPickupCancelledData } from '../domain/rma-pickup-message.types.js';
import { RmaAuthorizationService, type AuthorizationCase } from './rma-authorization.service.js';

const AUTH_ID = '0199f8c0-0000-7000-8000-0000000000aa';
const data: RmaPickupCancelledData = { rmaId: 'RMA-1', recordVersion: 3, cancelledAt: '2026-11-28T16:00:00Z', reasonCode: 'CUSTOMER_WITHDREW' };

const row = (overrides: Record<string, unknown> = {}) => ({
    delivery_complaint_case_id: 7,
    crm_case_id: 'CRM-9',
    case_version: 2,
    dispatch_id: 55,
    authorization_request_id: AUTH_ID,
    rma_id: 'RMA-1',
    authorization_status: 'approved',
    authorization_reason_code: null,
    authorization_record_version: null,
    ...overrides,
});

/** Routes each SQL: the case locked by RMA, and the case locked by authorization request. */
function setup(found: { byRma?: object | null; byRequest?: object | null }) {
    const query = vi.fn(async (sql: string, _params?: unknown[]) => {
        if (sql.includes('WHERE rma_id')) return found.byRma ? [found.byRma] : [];
        if (sql.includes('WHERE authorization_request_id')) return found.byRequest ? [found.byRequest] : [];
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

describe('RmaAuthorizationService.correlateCancellation (ST-308.3)', () => {
    it('returns the case of the RMA, locked', async () => {
        const { service, query, options } = setup({ byRma: row() });

        const found = await service.correlateCancellation(data, options);

        expect(found).toMatchObject({ complaintId: 7, rmaId: 'RMA-1', authorizationStatus: 'approved' });
        expect(String(query.mock.calls[0][0])).toContain('FOR UPDATE');
    });

    it('an RMA that did not come from a complaint has no case: Inventory can cancel it on its own', async () => {
        const { service, options } = setup({ byRma: null });

        expect(await service.correlateCancellation(data, options)).toBeNull();
    });

    it('accepts the authorizationRequestId when it is the one of the case', async () => {
        const { service, options } = setup({ byRma: row() });

        expect(await service.correlateCancellation({ ...data, authorizationRequestId: AUTH_ID }, options)).toMatchObject({ complaintId: 7 });
    });

    it('rejects an authorizationRequestId that belongs to another case or RMA', async () => {
        const { service, options } = setup({ byRma: row(), byRequest: row({ delivery_complaint_case_id: 8, authorization_request_id: 'other', rma_id: 'RMA-9' }) });

        expect(await codeOf(service.correlateCancellation({ ...data, authorizationRequestId: 'other' }, options))).toBe('ambiguous_correlation');
    });

    it('rejects an authorizationRequestId for an RMA that has no case', async () => {
        const { service, options } = setup({ byRma: null, byRequest: row({ rma_id: null }) });

        expect(await codeOf(service.correlateCancellation({ ...data, authorizationRequestId: AUTH_ID }, options))).toBe('ambiguous_correlation');
    });

    it('rejects an authorizationRequestId Dispatch does not know', async () => {
        const { service, options } = setup({ byRma: null, byRequest: null });

        expect(await codeOf(service.correlateCancellation({ ...data, authorizationRequestId: 'nope' }, options))).toBe('unknown_authorization');
    });
});

describe('RmaAuthorizationService.recordCancellation (ST-308.3)', () => {
    const complaint = (overrides: Partial<AuthorizationCase> = {}): AuthorizationCase => ({
        complaintId: 7,
        crmCaseId: 'CRM-9',
        caseVersion: 2,
        dispatchId: 55,
        authorizationRequestId: AUTH_ID,
        rmaId: 'RMA-1',
        authorizationStatus: 'approved',
        authorizationReasonCode: null,
        authorizationRecordVersion: null,
        cancellationRequestId: null,
        ...overrides,
    });

    it('marks the case cancelled and tells CRM the stop was cancelled, in the same transaction', async () => {
        const { service, query, record, options } = setup({});

        await service.recordCancellation(complaint(), data, 77, options);

        const [update] = query.mock.calls.filter(([sql]) => String(sql).includes('UPDATE delivery_complaint_cases'));
        expect(String(update[0])).toContain("authorization_status = 'cancelled'");
        expect(update[1]).toEqual([7, 'CUSTOMER_WITHDREW', '2026-11-28T16:00:00Z']);
        expect(record).toHaveBeenCalledWith(
            options.manager,
            { complaintId: 7, crmCaseId: 'CRM-9', caseVersion: 2, dispatchId: 55 },
            'pickup_cancelled',
            new Date('2026-11-28T16:00:00Z'),
            { rmaId: 'RMA-1', pickupDispatchId: 77, reasonCode: 'CUSTOMER_WITHDREW' },
        );
    });

    it.each([null, 'cancelled', 'rejected'] as const)('does nothing for a case whose status is %s', async (authorizationStatus) => {
        const { service, query, record, options } = setup({});

        await service.recordCancellation(complaint({ authorizationStatus }), data, 77, options);

        expect(query).not.toHaveBeenCalled();
        expect(record).not.toHaveBeenCalled();
    });
});
