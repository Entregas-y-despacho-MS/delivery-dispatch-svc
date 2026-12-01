import { EventEmitter2 } from '@nestjs/event-emitter';
import { describe, expect, it, vi } from 'vitest';
import { RouteBatchApprovalConflictException } from '../exceptions/route-batch-approval-conflict.exception.js';
import { RouteBatchFinalApprovalService } from './route-batch-final-approval.service.js';
import { RouteBatchResourcesService } from './route-batch-resources.service.js';

const orderEvents = { recordForDispatch: vi.fn(), record: vi.fn() };

/** A pickup the coordinator approves with the route (ST-299.3): it is `pickup_scheduled` and carries its own RMA. */
const pickupRow = (id: number, overrides: Record<string, unknown> = {}) => ({
  id, version: 3, status: 'pickup_scheduled', type: 'warehouse_return_pickup', priority: 'normal', source_order_ref: `RMA-${id}`,
  delivery_address: 'Test address', delivery_latitude: '-16.5', delivery_longitude: '-68.1',
  scheduled_window_start: new Date('2026-10-20T13:00:00Z'), scheduled_window_end: new Date('2026-10-20T15:00:00Z'), ...overrides,
});
const returnCase = (pickupId: number) => ({ complaintId: 900 + pickupId, crmCaseId: `CRM-${pickupId}`, caseVersion: 2, dispatchId: 400 + pickupId, rmaId: `RMA-${pickupId}` });

function createHarness(options: {
  batchVersion?: number; batchStatus?: string; dispatches?: any[]; packageCount?: number; emptyUpdate?: 'batch' | 'dispatch';
  /** Cases already locked for the pickups of the batch, by pickup id (ST-299.3). */
  returnCases?: Map<number, ReturnType<typeof returnCase>>;
} = {}) {
  const batch = {
    id: 12,
    version: options.batchVersion ?? 4,
    status: options.batchStatus ?? 'pending_final_review',
    shift_date: '2026-10-20',
    proposed_driver_id: 34,
    vehicle_id: 56,
    zone_name: 'Centro',
  };
  const dispatches = options.dispatches ?? [{
    id: 77,
    version: 2,
    status: 'scheduled',
    type: 'delivery',
    priority: 'urgent',
    source_order_ref: 'SO-77',
    delivery_address: 'Test address',
    delivery_latitude: '-16.5',
    delivery_longitude: '-68.1',
    scheduled_window_start: new Date('2026-10-20T13:00:00Z'),
    scheduled_window_end: new Date('2026-10-20T15:00:00Z'),
  }];
  let isTransactionActive = false;
  const manager = {
    query: vi.fn(async (sql: string) => {
      if (sql.includes('FROM route_batches b') && sql.includes('FOR UPDATE OF b')) return [batch];
      if (sql.includes('JOIN dispatch_types')) return dispatches;
      if (sql.includes('COUNT(p.dispatch_package_id)')) return dispatches.map((dispatch) => ({ dispatch_id: dispatch.id, package_count: String(options.packageCount ?? 1) }));
      if (sql.includes('source_order_ref = ANY')) return [];
      if (sql.includes('FROM vehicles v JOIN vehicle_statuses')) return [{ id: batch.vehicle_id }];
      if (sql.includes('FROM users u JOIN roles')) return [{ id: batch.proposed_driver_id }];
      if (sql.includes('route_batch_id <> $1')) return [];
      if (sql.includes('UPDATE route_batches')) return options.emptyUpdate === 'batch' ? [[], 0] : [[{ route_batch_id: batch.id }], 1];
      if (sql.includes('UPDATE dispatches')) return options.emptyUpdate === 'dispatch' ? [[], 0] : [[{ dispatch_id: dispatches[0]?.id }], 1];
      return [];
    }),
  };
  const runner = {
    manager,
    connect: vi.fn(),
    startTransaction: vi.fn(async () => { isTransactionActive = true; }),
    commitTransaction: vi.fn(async () => { isTransactionActive = false; }),
    rollbackTransaction: vi.fn(async () => { isTransactionActive = false; }),
    release: vi.fn(),
    get isTransactionActive() { return isTransactionActive; },
  };
  const dataSource = { createQueryRunner: vi.fn(() => runner) };
  const capacity = { assertAssignable: vi.fn().mockResolvedValue({ assignable: true }) };
  const events = { emit: vi.fn() };
  const manifests = { record: vi.fn().mockResolvedValue({ routeManifestId: 1, manifestVersion: 1, routeVersion: 2, stops: [] }) };
  const complaintUpdates = {
    lockCasesOfBatchPickups: vi.fn().mockResolvedValue(options.returnCases ?? new Map()),
    lockCaseOfPickup: vi.fn().mockResolvedValue(null),
    notify: vi.fn().mockResolvedValue({ messageId: 'msg', recordVersion: 1 }),
  };
  const returnPickups = { publishStatus: vi.fn().mockResolvedValue(1) };
  const service = new RouteBatchFinalApprovalService(dataSource as any, capacity as any, events as unknown as EventEmitter2, new RouteBatchResourcesService(), orderEvents as never, manifests as never, complaintUpdates as never, returnPickups as never);
  return { service, runner, manager, capacity, events, manifests, complaintUpdates, returnPickups };
}

describe('RouteBatchFinalApprovalService', () => {
  it('confirms the batch and dispatches in one transaction, then emits route.assigned', async () => {
    const { service, runner, manager, capacity, events } = createHarness();

    await expect(service.approve(12, { version: 4, dispatches: [{ dispatchId: 77, version: 2 }] }, 9))
      .resolves.toEqual({ routeBatchId: 12, version: 5, driverId: 34, vehicleId: 56, dispatchIds: [77] });

    expect(manager.query).toHaveBeenCalledWith(expect.stringContaining("SET status = $3, driver_id = $4"), expect.any(Array));
    expect(manager.query).toHaveBeenCalledWith(expect.stringContaining("VALUES ($1, 'assigned'"), expect.any(Array));
    expect(manager.query).toHaveBeenCalledWith(expect.stringContaining("VALUES ($1, 'final_approved'"), expect.any(Array));
    expect(capacity.assertAssignable).toHaveBeenCalledWith(12, 56, runner.manager);
    expect(runner.commitTransaction.mock.invocationCallOrder[0]).toBeLessThan(events.emit.mock.invocationCallOrder[0]);
    expect(events.emit).toHaveBeenCalledWith('route.assigned', {
      routeId: 12,
      driverId: 34,
      vehicleId: 56,
      dispatchIds: [77],
      dispatches: [{ dispatchId: 77, priority: 'urgent' }],
      zoneName: 'Centro',
      version: 5,
    });
    expect(orderEvents.recordForDispatch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'dispatch.assigned', newStatus: 'assigned' }), expect.anything());
  });

  describe('return pickups of a complaint (ST-299.3)', () => {
    const delivery = { ...pickupRow(77), type: 'delivery', status: 'scheduled', source_order_ref: 'SO-77', version: 2 };
    const request = (...rows: { id: number; version: number }[]) => ({ version: 4, dispatches: rows.map(({ id, version }) => ({ dispatchId: id, version })) });

    it('queues pickup_planned for each pickup of a complaint, in the same transaction, with the instant of the approval', async () => {
      const cases = new Map([[81, returnCase(81)], [82, returnCase(82)]]);
      const { service, manager, complaintUpdates, runner } = createHarness({ dispatches: [delivery, pickupRow(81), pickupRow(82)], returnCases: cases });
      const before = Date.now();

      await service.approve(12, request(delivery, pickupRow(81), pickupRow(82)), 9);

      expect(complaintUpdates.lockCasesOfBatchPickups).toHaveBeenCalledWith(manager, 12);
      expect(complaintUpdates.notify).toHaveBeenCalledTimes(2);
      for (const id of [81, 82]) {
        expect(complaintUpdates.notify).toHaveBeenCalledWith(manager, returnCase(id), 'pickup_planned', expect.any(Date), { pickupDispatchId: id });
      }
      const [, , , changedAt] = complaintUpdates.notify.mock.calls[0];
      expect((changedAt as Date).getTime()).toBeGreaterThanOrEqual(before);
      expect(complaintUpdates.notify.mock.invocationCallOrder[1]).toBeLessThan(runner.commitTransaction.mock.invocationCallOrder[0]);
    });

    it('locks the cases before it locks the batch, the order of the consumers of ST-308.3', async () => {
      const { service, manager, complaintUpdates } = createHarness({ dispatches: [pickupRow(81)], returnCases: new Map([[81, returnCase(81)]]) });

      await service.approve(12, request(pickupRow(81)), 9);

      const batchLock = manager.query.mock.invocationCallOrder[
        manager.query.mock.calls.findIndex(([sql]: [string]) => String(sql).includes('FOR UPDATE OF b'))
      ];
      expect(complaintUpdates.lockCasesOfBatchPickups.mock.invocationCallOrder[0]).toBeLessThan(batchLock);
    });

    it('queues nothing for a delivery, and never looks for a case for it', async () => {
      const { service, complaintUpdates } = createHarness();

      await service.approve(12, request({ id: 77, version: 2 }), 9);

      expect(complaintUpdates.lockCaseOfPickup).not.toHaveBeenCalled();
      expect(complaintUpdates.notify).not.toHaveBeenCalled();
    });

    it('queues nothing for a pickup that does not come from a complaint', async () => {
      const { service, complaintUpdates } = createHarness({ dispatches: [pickupRow(81)] });

      await service.approve(12, request(pickupRow(81)), 9);

      expect(complaintUpdates.notify).not.toHaveBeenCalled();
    });

    it('tells Inventory every return pickup was planned, with or without a complaint, but never a delivery (ST-308.4)', async () => {
      const { service, manager, returnPickups, complaintUpdates } = createHarness({ dispatches: [delivery, pickupRow(81)] });

      await service.approve(12, request(delivery, pickupRow(81)), 9);

      expect(complaintUpdates.notify).not.toHaveBeenCalled(); // no case for it
      expect(returnPickups.publishStatus).toHaveBeenCalledTimes(1);
      expect(returnPickups.publishStatus).toHaveBeenCalledWith(manager, { pickupDispatchId: 81, status: 'planned', changedAt: expect.any(Date) });
    });

    it('locks the case of a pickup that joined the batch after the cases were read, and still queues it', async () => {
      const { service, manager, complaintUpdates } = createHarness({ dispatches: [pickupRow(81)] });
      complaintUpdates.lockCaseOfPickup.mockResolvedValueOnce(returnCase(81));

      await service.approve(12, request(pickupRow(81)), 9);

      expect(complaintUpdates.lockCaseOfPickup).toHaveBeenCalledWith(manager, 81, { nowait: true });
      expect(complaintUpdates.notify).toHaveBeenCalledWith(manager, returnCase(81), 'pickup_planned', expect.any(Date), { pickupDispatchId: 81 });
    });

    it('refuses the approval, to be retried, when the case of a late pickup is held by someone else, instead of waiting for it', async () => {
      const { service, runner, events, complaintUpdates } = createHarness({ dispatches: [pickupRow(81)] });
      complaintUpdates.lockCaseOfPickup.mockRejectedValueOnce(Object.assign(new Error('could not obtain lock on row'), { code: '55P03' }));

      await expect(service.approve(12, request(pickupRow(81)), 9)).rejects.toMatchObject({
        response: { error: 'DISPATCH_VERSION_CONFLICT', message: expect.stringContaining('Dispatch 81') },
      });

      expect(runner.rollbackTransaction).toHaveBeenCalled();
      expect(runner.commitTransaction).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('does not hide any other failure of the late lock', async () => {
      const { service, complaintUpdates } = createHarness({ dispatches: [pickupRow(81)] });
      complaintUpdates.lockCaseOfPickup.mockRejectedValueOnce(Object.assign(new Error('connection lost'), { code: '08006' }));

      await expect(service.approve(12, request(pickupRow(81)), 9)).rejects.toThrow('connection lost');
    });

    it('queues nothing when the approval is refused', async () => {
      const { service, runner, complaintUpdates } = createHarness({ dispatches: [pickupRow(81)], returnCases: new Map([[81, returnCase(81)]]) });

      await expect(service.approve(12, { version: 99, dispatches: [{ dispatchId: 81, version: 3 }] }, 9)).rejects.toBeInstanceOf(RouteBatchApprovalConflictException);

      expect(complaintUpdates.notify).not.toHaveBeenCalled();
      expect(runner.commitTransaction).not.toHaveBeenCalled();
    });

    it('rolls back the approval and emits nothing when the update cannot be queued', async () => {
      const { service, runner, events, complaintUpdates } = createHarness({ dispatches: [pickupRow(81)], returnCases: new Map([[81, returnCase(81)]]) });
      complaintUpdates.notify.mockRejectedValueOnce(new Error('outbox down'));

      await expect(service.approve(12, request(pickupRow(81)), 9)).rejects.toThrow('outbox down');

      expect(runner.rollbackTransaction).toHaveBeenCalled();
      expect(runner.commitTransaction).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });
  });

  it('freezes the confirmed manifest in the same transaction, with the version the batch just reached', async () => {
    const { service, runner, manager, manifests } = createHarness();

    await service.approve(12, { version: 4, dispatches: [{ dispatchId: 77, version: 2 }] }, 9);

    expect(manifests.record).toHaveBeenCalledTimes(1);
    expect(manifests.record).toHaveBeenCalledWith(manager, { routeBatchId: 12, kind: 'confirmed', actorUserId: 9 });
    const approvalUpdate = manager.query.mock.invocationCallOrder[
      manager.query.mock.calls.findIndex(([sql]: [string]) => String(sql).includes('SET status = $3, driver_id = $4'))
    ];
    expect(manifests.record.mock.invocationCallOrder[0]).toBeGreaterThan(approvalUpdate);
    expect(manifests.record.mock.invocationCallOrder[0]).toBeLessThan(runner.commitTransaction.mock.invocationCallOrder[0]);
  });

  it('rolls back the approval and emits nothing when the manifest cannot be written', async () => {
    const { service, runner, events, manifests } = createHarness();
    manifests.record.mockRejectedValueOnce(new Error('manifest down'));

    await expect(service.approve(12, { version: 4, dispatches: [{ dispatchId: 77, version: 2 }] }, 9)).rejects.toThrow('manifest down');

    expect(runner.rollbackTransaction).toHaveBeenCalled();
    expect(runner.commitTransaction).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('emits the approved dispatch and priority snapshot in the event order', async () => {
    const dispatches = [
      {
        id: 77,
        version: 2,
        status: 'scheduled',
        type: 'delivery',
        priority: 'normal',
        source_order_ref: 'SO-77',
        delivery_address: 'First stop',
        delivery_latitude: '-16.5',
        delivery_longitude: '-68.1',
        scheduled_window_start: new Date('2026-10-20T13:00:00Z'),
        scheduled_window_end: new Date('2026-10-20T15:00:00Z'),
      },
      {
        id: 78,
        version: 3,
        status: 'scheduled',
        type: 'delivery',
        priority: 'urgent',
        source_order_ref: 'SO-78',
        delivery_address: 'Second stop',
        delivery_latitude: '-16.4',
        delivery_longitude: '-68.0',
        scheduled_window_start: new Date('2026-10-20T15:00:00Z'),
        scheduled_window_end: new Date('2026-10-20T17:00:00Z'),
      },
    ];
    const { service, events } = createHarness({ dispatches });

    await service.approve(12, {
      version: 4,
      dispatches: [{ dispatchId: 77, version: 2 }, { dispatchId: 78, version: 3 }],
    }, 9);

    expect(events.emit).toHaveBeenCalledWith('route.assigned', expect.objectContaining({
      dispatchIds: [77, 78],
      dispatches: [{ dispatchId: 77, priority: 'normal' }, { dispatchId: 78, priority: 'urgent' }],
      zoneName: 'Centro',
    }));
  });

  it('rejects a stale batch version and rolls back without emitting', async () => {
    const { service, runner, events } = createHarness({ batchVersion: 5 });

    await expect(service.approve(12, { version: 4, dispatches: [{ dispatchId: 77, version: 2 }] }, 9))
      .rejects.toBeInstanceOf(RouteBatchApprovalConflictException);

    expect(runner.rollbackTransaction).toHaveBeenCalledOnce();
    expect(runner.commitTransaction).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('accepts a pickup_scheduled customer pickup with no registered packages, moving it to assigned', async () => {
    const pickup = {
      id: 90, version: 1, status: 'pickup_scheduled', type: 'warehouse_return_pickup',
      priority: 'normal', source_order_ref: 'MANUAL-DSP-90',
      delivery_address: 'Customer home address', delivery_latitude: '-16.5', delivery_longitude: '-68.1',
      scheduled_window_start: new Date('2026-10-20T13:00:00Z'), scheduled_window_end: new Date('2026-10-20T15:00:00Z'),
    };
    const { service, manager } = createHarness({ dispatches: [pickup], packageCount: 0 });

    await expect(service.approve(12, { version: 4, dispatches: [{ dispatchId: 90, version: 1 }] }, 9))
      .resolves.toMatchObject({ dispatchIds: [90] });

    const update = manager.query.mock.calls.find(([sql]) => String(sql).includes('UPDATE dispatches'));
    expect(update?.[1]).toEqual([90, 12, 1, 'assigned', 'pickup_scheduled']);
  });

  it('rejects a delivery with no registered packages, but a pickup alongside it in the same batch still passes', async () => {
    const delivery = {
      id: 77, version: 2, status: 'scheduled', type: 'delivery', priority: 'normal', source_order_ref: 'SO-77',
      delivery_address: 'Test address', delivery_latitude: '-16.5', delivery_longitude: '-68.1',
      scheduled_window_start: new Date('2026-10-20T13:00:00Z'), scheduled_window_end: new Date('2026-10-20T15:00:00Z'),
    };
    const pickup = {
      id: 90, version: 1, status: 'pickup_scheduled', type: 'warehouse_return_pickup', priority: 'normal', source_order_ref: 'MANUAL-DSP-90',
      delivery_address: 'Customer home address', delivery_latitude: '-16.5', delivery_longitude: '-68.1',
      scheduled_window_start: new Date('2026-10-20T13:00:00Z'), scheduled_window_end: new Date('2026-10-20T15:00:00Z'),
    };
    const { service } = createHarness({ dispatches: [delivery, pickup], packageCount: 0 });

    await expect(service.approve(12, { version: 4, dispatches: [{ dispatchId: 77, version: 2 }, { dispatchId: 90, version: 1 }] }, 9))
      .rejects.toMatchObject({ response: { error: 'DISPATCH_PACKAGES_REQUIRED', message: expect.stringContaining('77') } });
  });

  it('answers ROUTE_BATCH_VERSION_CONFLICT and rolls back when the guarded batch UPDATE touches no row', async () => {
    const { service, runner, events } = createHarness({ emptyUpdate: 'batch' });

    await expect(service.approve(12, { version: 4, dispatches: [{ dispatchId: 77, version: 2 }] }, 9))
      .rejects.toMatchObject({ response: { error: 'ROUTE_BATCH_VERSION_CONFLICT' } });

    expect(runner.rollbackTransaction).toHaveBeenCalledOnce();
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('answers DISPATCH_VERSION_CONFLICT and rolls back when the guarded dispatch UPDATE touches no row', async () => {
    const { service, runner, events } = createHarness({ emptyUpdate: 'dispatch' });

    await expect(service.approve(12, { version: 4, dispatches: [{ dispatchId: 77, version: 2 }] }, 9))
      .rejects.toMatchObject({ response: { error: 'DISPATCH_VERSION_CONFLICT' } });

    expect(runner.rollbackTransaction).toHaveBeenCalledOnce();
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('rejects an unvalidated batch before changing assignments', async () => {
    const { service, runner, manager, events } = createHarness({ batchStatus: 'provisional' });

    await expect(service.approve(12, { version: 4, dispatches: [{ dispatchId: 77, version: 2 }] }, 9))
      .rejects.toMatchObject({ response: { error: 'ROUTE_BATCH_NOT_PENDING_FINAL_REVIEW' } });

    expect(manager.query).not.toHaveBeenCalledWith(expect.stringContaining('UPDATE route_batches'), expect.anything());
    expect(runner.rollbackTransaction).toHaveBeenCalledOnce();
    expect(events.emit).not.toHaveBeenCalled();
  });
});
