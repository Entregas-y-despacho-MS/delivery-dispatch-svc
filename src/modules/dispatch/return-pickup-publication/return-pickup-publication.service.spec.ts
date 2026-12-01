import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { EntityManager } from 'typeorm';
import type { MessageEnvelope } from '../../../plugins/messaging/envelope/message-envelope.js';
import { MessageValidator } from '../../../plugins/messaging/envelope/message-validator.js';
import { ReturnPickupPublicationService } from './return-pickup-publication.service.js';

const validator = MessageValidator.fromDirectory(resolve(process.cwd(), 'contracts/messages'));
const AUTH_ID = '0199f8c0-0000-7000-8000-0000000000aa';
const AT = new Date('2026-11-29T15:00:00.000Z');

interface Identity {
    rma_id: string;
    complaint_id: number | null;
    crm_case_id: string | null;
    claimed_dispatch_id: number | null;
    authorization_request_id: string | null;
}
const withCase: Identity = { rma_id: 'RMA-1', complaint_id: 7, crm_case_id: 'CRM-9', claimed_dispatch_id: 55, authorization_request_id: AUTH_ID };
const withoutCase: Identity = { rma_id: 'RMA-1', complaint_id: null, crm_case_id: null, claimed_dispatch_id: null, authorization_request_id: null };

/** The outbox of the test checks every message against its real schema, as `OutboxService` does, and keeps what was queued. */
function setup(identity: Identity | null, versions: number[] = [1, 2, 3]) {
    const queued: MessageEnvelope[] = [];
    const outbox = {
        enqueue: vi.fn(async (envelope: MessageEnvelope) => {
            const result = validator.validate(envelope.type, envelope);
            if (!result.valid) throw new Error(`contract: ${JSON.stringify(result.errors)}`);
            queued.push(envelope);
            return true;
        }),
    };
    let next = 0;
    const query = vi.fn(async (sql: string, _params?: unknown[]) => {
        if (sql.includes('FROM dispatches d')) return identity ? [identity] : [];
        if (sql.includes('UPDATE dispatches')) return [[{ return_pickup_record_version: versions[next++] }], 1];
        return [];
    });
    const service = new ReturnPickupPublicationService(outbox as never);
    return { service, outbox, queued, query, manager: { query } as unknown as EntityManager };
}
const countersRaised = (query: ReturnType<typeof setup>['query']) => query.mock.calls.filter(([sql]) => String(sql).includes('UPDATE dispatches')).length;

describe('ReturnPickupPublicationService.publishStatus (ST-308.4)', () => {
    it('queues status_changed with the RMA, the pickup, the version and the four fields of the complaint', async () => {
        const { service, queued, manager } = setup(withCase);

        const version = await service.publishStatus(manager, { pickupDispatchId: 77, status: 'picked_up', changedAt: AT });

        expect(version).toBe(1);
        expect(queued).toHaveLength(1);
        expect(queued[0].type).toBe('dispatch.return_pickup.status_changed');
        expect(queued[0].data).toEqual({
            rmaId: 'RMA-1', pickupDispatchId: 77, recordVersion: 1, status: 'picked_up', changedAt: AT.toISOString(),
            authorizationRequestId: AUTH_ID, complaintId: 7, crmCaseId: 'CRM-9', dispatchId: 55,
        });
        expect(queued[0].occurredAt).toBe(AT.toISOString());
    });

    it('an RMA that did not come from a complaint carries none of the four fields (all or nothing)', async () => {
        const { service, queued, manager } = setup(withoutCase);

        await service.publishStatus(manager, { pickupDispatchId: 77, status: 'planned', changedAt: AT });

        expect(queued[0].data).toEqual({ rmaId: 'RMA-1', pickupDispatchId: 77, recordVersion: 1, status: 'planned', changedAt: AT.toISOString() });
    });

    it.each(['pickup_failed', 'cancelled'] as const)('%s carries its reason code', async (status) => {
        const { service, queued, manager } = setup(withCase);

        await service.publishStatus(manager, { pickupDispatchId: 77, status, changedAt: AT, reasonCode: 'CUSTOMER_ABSENT' });

        expect(queued[0].data).toMatchObject({ status, reasonCode: 'CUSTOMER_ABSENT' });
    });

    it.each(['pickup_failed', 'cancelled'] as const)('%s without a reason code does not fit the contract: nothing is queued', async (status) => {
        const { service, queued, manager } = setup(withCase);

        await expect(service.publishStatus(manager, { pickupDispatchId: 77, status, changedAt: AT })).rejects.toThrow(/contract/);

        expect(queued).toEqual([]);
    });

    it.each(['planned', 'picked_up', 'arrived'] as const)('%s fits the contract', async (status) => {
        const { service, queued, manager } = setup(withCase);

        await service.publishStatus(manager, { pickupDispatchId: 77, status, changedAt: AT });

        expect(queued).toHaveLength(1);
    });

    it('raises the counter of the pickup with one UPDATE … RETURNING and uses it as the recordVersion', async () => {
        const { service, queued, query, manager } = setup(withCase, [4]);

        const version = await service.publishStatus(manager, { pickupDispatchId: 77, status: 'arrived', changedAt: AT });

        expect(version).toBe(4);
        const [update] = query.mock.calls.filter(([sql]) => String(sql).includes('UPDATE dispatches'));
        expect(String(update[0])).toContain('return_pickup_record_version = return_pickup_record_version + 1');
        expect(update[1]).toEqual([77]);
        expect(queued[0].data).toMatchObject({ recordVersion: 4 });
    });

    it('consecutive changes get consecutive versions and different message ids', async () => {
        const { service, queued, manager } = setup(withCase);

        await service.publishStatus(manager, { pickupDispatchId: 77, status: 'planned', changedAt: AT });
        await service.publishStatus(manager, { pickupDispatchId: 77, status: 'picked_up', changedAt: AT });

        expect(queued.map((m) => (m.data as { recordVersion: number }).recordVersion)).toEqual([1, 2]);
        expect(new Set(queued.map((m) => m.messageId)).size).toBe(2);
    });

    it('the message id is deterministic for the same pickup, status and version, and valid for the contract', async () => {
        const a = setup(withCase, [3]);
        const b = setup(withCase, [3]);

        await a.service.publishStatus(a.manager, { pickupDispatchId: 77, status: 'arrived', changedAt: AT });
        await b.service.publishStatus(b.manager, { pickupDispatchId: 77, status: 'arrived', changedAt: AT });

        expect(a.queued[0].messageId).toBe(b.queued[0].messageId);
        expect(a.queued[0].messageId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    });

    it('a pickup registered by hand (no RMA) is not told to Inventory: no counter, no message', async () => {
        const { service, queued, query, manager } = setup({ ...withoutCase, rma_id: 'MANUAL-DSP-2026-00001' });

        expect(await service.publishStatus(manager, { pickupDispatchId: 77, status: 'planned', changedAt: AT })).toBeNull();

        expect(queued).toEqual([]);
        expect(countersRaised(query)).toBe(0);
    });

    it('a dispatch that is not a return pickup is not told: no counter, no message', async () => {
        const { service, queued, query, manager } = setup(null);

        expect(await service.publishStatus(manager, { pickupDispatchId: 12, status: 'planned', changedAt: AT })).toBeNull();

        expect(queued).toEqual([]);
        expect(countersRaised(query)).toBe(0);
    });

    it('never locks the complaint case: only the pickup row is touched', async () => {
        const { service, query, manager } = setup(withCase);

        await service.publishStatus(manager, { pickupDispatchId: 77, status: 'planned', changedAt: AT });

        expect(query.mock.calls.some(([sql]) => /FOR UPDATE/i.test(String(sql)))).toBe(false);
    });
});

describe('ReturnPickupPublicationService.publishException (ST-308.4)', () => {
    const exception = {
        pickupDispatchId: 77,
        incidentId: '0199f8c0-0000-7000-8000-0000000000cc',
        reasonCode: 'QUANTITY_MISMATCH',
        items: [{ packageId: 'PKG-1', expectedQuantity: 2, observedQuantity: 1 }, { itemCode: 'SKU-9', expectedQuantity: 3, observedQuantity: 0 }],
        evidenceRefs: ['0199f8c0-0000-7000-8000-0000000000dd'],
        nextStep: 'await_new_instructions' as const,
        reportedAt: AT,
    };

    it('queues exception_reported with the incident, the quantities, the evidence references and the next step', async () => {
        const { service, queued, manager } = setup(withCase);

        const version = await service.publishException(manager, exception);

        expect(version).toBe(1);
        expect(queued[0].type).toBe('dispatch.return_pickup.exception_reported');
        expect(queued[0].data).toEqual({
            rmaId: 'RMA-1', pickupDispatchId: 77, recordVersion: 1, incidentId: exception.incidentId, reasonCode: 'QUANTITY_MISMATCH',
            items: exception.items, evidenceRefs: exception.evidenceRefs, nextStep: 'await_new_instructions', reportedAt: AT.toISOString(),
            authorizationRequestId: AUTH_ID, complaintId: 7, crmCaseId: 'CRM-9', dispatchId: 55,
        });
    });

    it('shares the version sequence with status_changed', async () => {
        const { service, queued, manager } = setup(withCase);

        await service.publishStatus(manager, { pickupDispatchId: 77, status: 'picked_up', changedAt: AT });
        await service.publishException(manager, exception);

        expect(queued.map((m) => (m.data as { recordVersion: number }).recordVersion)).toEqual([1, 2]);
    });

    it('evidence is optional and goes out as opaque references only', async () => {
        const { service, queued, manager } = setup(withoutCase);

        await service.publishException(manager, { ...exception, evidenceRefs: undefined });

        expect(queued[0].data).not.toHaveProperty('evidenceRefs');
        expect(queued[0].data).not.toHaveProperty('complaintId');
    });

    it.each([
        ['an item with both identifiers', { packageId: 'PKG-1', itemCode: 'SKU-1', expectedQuantity: 1, observedQuantity: 0 }],
        ['an item with no identifier', { expectedQuantity: 1, observedQuantity: 0 }],
        ['a negative quantity', { packageId: 'PKG-1', expectedQuantity: -1, observedQuantity: 0 }],
    ])('%s does not fit the contract: nothing is queued', async (_name, item) => {
        const { service, queued, manager } = setup(withCase);

        await expect(service.publishException(manager, { ...exception, items: [item] })).rejects.toThrow(/contract/);

        expect(queued).toEqual([]);
    });

    it('a pickup registered by hand is not told', async () => {
        const { service, queued, manager } = setup({ ...withoutCase, rma_id: 'MANUAL-DSP-2026-00001' });

        expect(await service.publishException(manager, exception)).toBeNull();
        expect(queued).toEqual([]);
    });
});

describe('ReturnPickupPublicationService.publishCancelRequested (ST-308.4)', () => {
    const input = {
        complaint: { authorizationRequestId: AUTH_ID, complaintId: 7, crmCaseId: 'CRM-9', dispatchId: 55, rmaId: 'RMA-1' },
        pickupDispatchId: 77,
        reasonCode: 'CUSTOMER_WITHDREW',
        requestedAt: AT,
    };

    it('queues cancel_requested whose cancellationRequestId is the messageId, and answers it for the case', async () => {
        const { service, queued, manager } = setup(withCase);

        const result = await service.publishCancelRequested(manager, input);

        expect(result.recordVersion).toBe(1);
        expect(queued[0].type).toBe('dispatch.return_authorization.cancel_requested');
        expect(queued[0].messageId).toBe(result.cancellationRequestId);
        expect(queued[0].data).toEqual({
            cancellationRequestId: result.cancellationRequestId, rmaId: 'RMA-1', pickupDispatchId: 77, recordVersion: 1,
            reasonCode: 'CUSTOMER_WITHDREW', requestedAt: AT.toISOString(),
            authorizationRequestId: AUTH_ID, complaintId: 7, crmCaseId: 'CRM-9', dispatchId: 55,
        });
    });

    it('the pickup is optional (the request may come before it exists)', async () => {
        const { service, queued, manager } = setup(withCase);

        await service.publishCancelRequested(manager, { ...input, pickupDispatchId: undefined });

        expect(queued[0].data).not.toHaveProperty('pickupDispatchId');
    });

    it('does not use the per-pickup counter: its version belongs to the RMA', async () => {
        const { service, query, manager } = setup(withCase);

        await service.publishCancelRequested(manager, input);

        expect(countersRaised(query)).toBe(0);
    });

    it('a reason code that does not fit the contract queues nothing', async () => {
        const { service, queued, manager } = setup(withCase);

        await expect(service.publishCancelRequested(manager, { ...input, reasonCode: 'not a code' })).rejects.toThrow(/contract/);

        expect(queued).toEqual([]);
    });
});
