import { describe, expect, it, vi } from 'vitest';
import type { EntityManager } from 'typeorm';
import { RejectedMessageException } from '../../../../plugins/messaging/exceptions/rejected-message.exception.js';
import { RmaAuthorizationService } from './rma-authorization.service.js';

const AUTH_ID = '0199f8c0-0000-7000-8000-0000000000aa';
const rejected = { authorizationRequestId: AUTH_ID, decision: 'rejected' as const, decidedAt: '2026-11-28T15:00:00Z', reasonCode: 'NO_STOCK', recordVersion: 1 };

const row = (overrides: Record<string, unknown> = {}) => ({
    delivery_complaint_case_id: 7,
    crm_case_id: 'CRM-9',
    case_version: 2,
    dispatch_id: 55,
    authorization_request_id: AUTH_ID,
    rma_id: null,
    authorization_status: null,
    authorization_reason_code: null,
    authorization_record_version: null,
    ...overrides,
});

function setup(found: object | null) {
    const query = vi.fn(async (sql: string, _params?: unknown[]) => (sql.includes('WHERE authorization_request_id') && found ? [found] : []));
    const record = vi.fn().mockResolvedValue({ messageId: 'm', recordVersion: 1 });
    const service = new RmaAuthorizationService({ record } as never);
    const wrote = () => query.mock.calls.some(([sql]) => String(sql).includes('UPDATE delivery_complaint_cases'));
    return { service, query, record, wrote, options: { manager: { query } as unknown as EntityManager } };
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
    const error = await promise.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RejectedMessageException);
    return (error as RejectedMessageException).reasonCode;
}

describe('RmaAuthorizationService.recordRejection (ST-308.3)', () => {
    it('stores the first rejection on the case and tells CRM with the reason, in the same transaction', async () => {
        const { service, query, record, options } = setup(row());

        expect(await service.recordRejection(rejected, options)).toBe('recorded');

        const [update] = query.mock.calls.filter(([sql]) => String(sql).includes('UPDATE delivery_complaint_cases'));
        expect(String(update[0])).toContain("authorization_status = 'rejected'");
        expect(String(update[0])).not.toContain('rma_id');
        expect(update[1]).toEqual([7, 'NO_STOCK', '2026-11-28T15:00:00Z', 1]);
        expect(record).toHaveBeenCalledWith(
            options.manager,
            { complaintId: 7, crmCaseId: 'CRM-9', caseVersion: 2, dispatchId: 55 },
            'authorization_rejected',
            new Date('2026-11-28T15:00:00Z'),
            { reasonCode: 'NO_STOCK' },
        );
    });

    it('locks the case row before deciding anything', async () => {
        const { service, query, options } = setup(row());

        await service.recordRejection(rejected, options);

        expect(String(query.mock.calls[0][0])).toContain('FOR UPDATE');
    });

    it('never creates or touches a pickup', async () => {
        const { service, query, options } = setup(row());

        await service.recordRejection(rejected, options);

        expect(query.mock.calls.some(([sql]) => /dispatches|dispatch_packages|dispatch_events/.test(String(sql)))).toBe(false);
    });

    it('rejects a request Dispatch does not know', async () => {
        const { service, record, wrote, options } = setup(null);

        expect(await codeOf(service.recordRejection(rejected, options))).toBe('unknown_authorization');
        expect(wrote()).toBe(false);
        expect(record).not.toHaveBeenCalled();
    });

    it.each(['approved', 'cancel_pending', 'cancelled'])('rejects a rejection of a request that is already %s', async (status) => {
        const { service, record, wrote, options } = setup(row({ rma_id: 'RMA-1', authorization_status: status }));

        expect(await codeOf(service.recordRejection(rejected, options))).toBe('authorization_already_approved');
        expect(wrote()).toBe(false);
        expect(record).not.toHaveBeenCalled();
    });

    it.each([1, 2])('ignores a repeated or stale rejection (version %i, stored 2)', async (recordVersion) => {
        const { service, record, wrote, options } = setup(row({ authorization_status: 'rejected', authorization_reason_code: 'NO_STOCK', authorization_record_version: 2 }));

        expect(await service.recordRejection({ ...rejected, recordVersion }, options)).toBe('ignored');
        expect(wrote()).toBe(false);
        expect(record).not.toHaveBeenCalled();
    });

    it('a newer rejection with the same reason refreshes the stored data and does not tell CRM again', async () => {
        const { service, record, wrote, options } = setup(row({ authorization_status: 'rejected', authorization_reason_code: 'NO_STOCK', authorization_record_version: 1 }));

        expect(await service.recordRejection({ ...rejected, recordVersion: 2 }, options)).toBe('updated');
        expect(wrote()).toBe(true);
        expect(record).not.toHaveBeenCalled();
    });

    it('a newer rejection with another reason changes the case and tells CRM the state in force', async () => {
        const { service, record, options } = setup(row({ authorization_status: 'rejected', authorization_reason_code: 'NO_STOCK', authorization_record_version: 1 }));

        expect(await service.recordRejection({ ...rejected, recordVersion: 2, reasonCode: 'OUT_OF_WARRANTY' }, options)).toBe('updated');
        expect(record).toHaveBeenCalledWith(options.manager, expect.anything(), 'authorization_rejected', expect.any(Date), { reasonCode: 'OUT_OF_WARRANTY' });
    });
});
