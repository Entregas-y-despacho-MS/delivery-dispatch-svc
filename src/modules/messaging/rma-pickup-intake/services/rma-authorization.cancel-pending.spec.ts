import { describe, expect, it, vi } from 'vitest';
import type { EntityManager } from 'typeorm';
import { RejectedMessageException } from '../../../../plugins/messaging/exceptions/rejected-message.exception.js';
import type { RmaPickupCancelledData } from '../domain/rma-pickup-message.types.js';
import { RmaAuthorizationService, type AuthorizationCase } from './rma-authorization.service.js';

const AUTH_ID = '0199f8c0-0000-7000-8000-0000000000aa';
const CANCEL_ID = '0199f8c0-0000-7000-8000-0000000000bb';
const data: RmaPickupCancelledData = { rmaId: 'RMA-1', recordVersion: 3, cancelledAt: '2026-11-29T16:00:00Z', reasonCode: 'CUSTOMER_WITHDREW', cancellationRequestId: CANCEL_ID };

const row = (overrides: Record<string, unknown> = {}) => ({
    delivery_complaint_case_id: 7,
    crm_case_id: 'CRM-9',
    case_version: 2,
    dispatch_id: 55,
    authorization_request_id: AUTH_ID,
    rma_id: 'RMA-1',
    authorization_status: 'cancel_pending',
    authorization_reason_code: null,
    authorization_record_version: null,
    cancellation_request_id: CANCEL_ID,
    ...overrides,
});

function setup(byRma: object | null) {
    const query = vi.fn(async (sql: string, _params?: unknown[]) => (sql.includes('WHERE rma_id') && byRma ? [byRma] : []));
    const record = vi.fn().mockResolvedValue({ messageId: 'm', recordVersion: 1 });
    return { service: new RmaAuthorizationService({ record } as never), query, record, options: { manager: { query } as unknown as EntityManager } };
}
const codeOf = async (promise: Promise<unknown>) => ((await promise.catch((e: unknown) => e)) as RejectedMessageException).reasonCode;

describe('cancellation requested by Despachos (ST-308.4): correlation', () => {
    it('accepts the confirmation that answers the request of the case', async () => {
        const { service, options } = setup(row());

        expect(await service.correlateCancellation(data, options)).toMatchObject({ complaintId: 7, authorizationStatus: 'cancel_pending', cancellationRequestId: CANCEL_ID });
    });

    it('rejects a confirmation that answers another request', async () => {
        const { service, options } = setup(row({ cancellation_request_id: 'someone-elses' }));

        expect(await codeOf(service.correlateCancellation(data, options))).toBe('ambiguous_correlation');
    });

    it('rejects a confirmation of a request for an RMA that has no case, or whose case asked for none', async () => {
        const noCase = setup(null);
        expect(await codeOf(noCase.service.correlateCancellation(data, noCase.options))).toBe('ambiguous_correlation');
        const noRequest = setup(row({ authorization_status: 'approved', cancellation_request_id: null }));
        expect(await codeOf(noRequest.service.correlateCancellation(data, noRequest.options))).toBe('ambiguous_correlation');
    });

    it('Inventory can still cancel on its own: no request to match', async () => {
        const { service, options } = setup(row({ authorization_status: 'approved', cancellation_request_id: null }));

        expect(await service.correlateCancellation({ ...data, cancellationRequestId: undefined }, options)).toMatchObject({ authorizationStatus: 'approved' });
    });
});

describe('cancellation requested by Despachos (ST-308.4): the case ends cancelled', () => {
    const complaint = (overrides: Partial<AuthorizationCase> = {}): AuthorizationCase => ({
        complaintId: 7, crmCaseId: 'CRM-9', caseVersion: 2, dispatchId: 55, authorizationRequestId: AUTH_ID, rmaId: 'RMA-1',
        authorizationStatus: 'cancel_pending', authorizationReasonCode: null, authorizationRecordVersion: null, cancellationRequestId: CANCEL_ID,
        ...overrides,
    });

    it('a cancel_pending case becomes cancelled, keeps its request and tells CRM', async () => {
        const { service: svc, query, record, options } = setup(null);

        await svc.recordCancellation(complaint(), data, 77, options);

        const [update] = query.mock.calls.filter(([sql]) => String(sql).includes('UPDATE delivery_complaint_cases'));
        expect(String(update[0])).toContain("authorization_status = 'cancelled'");
        expect(String(update[0])).not.toContain('cancellation_');
        expect(update[1]).toEqual([7, 'CUSTOMER_WITHDREW', '2026-11-29T16:00:00Z']);
        expect(record).toHaveBeenCalledWith(options.manager, expect.anything(), 'pickup_cancelled', new Date('2026-11-29T16:00:00Z'), { rmaId: 'RMA-1', pickupDispatchId: 77, reasonCode: 'CUSTOMER_WITHDREW' });
    });

    it.each(['cancelled', 'rejected'] as const)('does nothing for a case already %s', async (authorizationStatus) => {
        const { query, record, options } = setup(null);

        await new RmaAuthorizationService({ record } as never).recordCancellation(complaint({ authorizationStatus }), data, 77, options);

        expect(query).not.toHaveBeenCalled();
        expect(record).not.toHaveBeenCalled();
    });
});
