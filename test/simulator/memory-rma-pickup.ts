import type { RmaPickupRequestedData } from '../../src/modules/messaging/rma-pickup-intake/domain/rma-pickup-message.types.js';
import { RmaSyncStatePort, type RmaSyncState } from '../../src/modules/messaging/rma-pickup-intake/ports/rma-sync-state.port.js';
import { MANUAL_SOURCE_REF_PREFIX, PickupOrderService, type RmaPickupOutcome } from '../../src/modules/messaging/rma-pickup-intake/services/pickup-order.service.js';
import { RmaAuthorizationService } from '../../src/modules/messaging/rma-pickup-intake/services/rma-authorization.service.js';
import type { TransactionOptions } from '../../src/plugins/messaging/inbound-message-transaction.port.js';
import { RejectedMessageException } from '../../src/plugins/messaging/exceptions/rejected-message.exception.js';
import type { MemoryTransactionParticipant } from '../../src/plugins/messaging/memory/memory-inbound-message-transaction.adapter.js';

/**
 * In-memory doubles of the two SQL collaborators of `RmaPickupConsumer` (ST-238.2), shared by the simulator
 * harness and the integration spec of the RMA circuit. They take part in the rollback of
 * `MemoryInboundMessageTransactionAdapter`, so a rejected message leaves nothing behind, as in PostgreSQL.
 * The SQL itself (`PickupOrderService`, `TypeOrmRmaSyncStateAdapter`) has its own unit specs.
 */
export class MemoryRmaSyncStateAdapter extends RmaSyncStatePort implements MemoryTransactionParticipant<RmaSyncState[]> {
    private rows = new Map<string, RmaSyncState>();

    async find(rmaId: string): Promise<RmaSyncState | null> {
        const row = this.rows.get(rmaId);
        return row ? { ...row } : null;
    }

    async save(state: RmaSyncState): Promise<void> {
        this.rows.set(state.rmaId, { ...state });
    }

    snapshot(): RmaSyncState[] {
        return [...this.rows.values()].map((row) => ({ ...row }));
    }

    restore(snapshot: RmaSyncState[]): void {
        this.rows = new Map(snapshot.map((row) => [row.rmaId, row]));
    }
}

export interface MemoryPickupRecord {
    dispatchId: number;
    rmaId: string;
    dispatchType: 'warehouse_return_pickup';
    status: 'pickup_scheduled' | 'address_review';
    address: string;
    hasCoordinates: boolean;
    contactName: string;
    returnReason: string;
    warehouseCode: string;
    estimatedBoxes: number | null;
    preferredPickupDate: string | null;
    recordVersion: number;
}

/**
 * Same decisions as `PickupOrderService.createFromRma`: a reserved `MANUAL-` rmaId or an unknown warehouse reject,
 * no coordinates → `address_review`.
 */
export class MemoryPickupOrderService extends PickupOrderService implements MemoryTransactionParticipant<MemoryPickupRecord[]> {
    records: MemoryPickupRecord[] = [];

    constructor(private readonly knownWarehouses: Set<string>) {
        super(undefined as never); // the in-memory circuit never cancels a stop: there is no DispatchCancelService behind it
    }

    async createFromRma(
        data: RmaPickupRequestedData,
    ): Promise<{ dispatchId: number; status: 'pickup_scheduled' | 'address_review' }> {
        if (data.rmaId.startsWith(MANUAL_SOURCE_REF_PREFIX)) {
            throw new RejectedMessageException(
                [{ path: '/data/rmaId', keyword: 'reservedPrefix', message: `rmaId must not start with ${MANUAL_SOURCE_REF_PREFIX}.` }],
                'reserved_rma_prefix',
            );
        }
        if (!this.knownWarehouses.has(data.warehouseId)) {
            throw new RejectedMessageException(
                [{ path: '/data/warehouseId', keyword: 'unknownWarehouse', message: `Unknown warehouse ${data.warehouseId}.` }],
                'unknown_warehouse',
            );
        }
        const status = data.pickupAddress.location ? 'pickup_scheduled' : 'address_review';
        const dispatchId = this.records.length + 1;
        this.records.push({
            dispatchId,
            rmaId: data.rmaId,
            dispatchType: 'warehouse_return_pickup',
            status,
            address: data.pickupAddress.line,
            hasCoordinates: data.pickupAddress.location !== undefined,
            contactName: data.contact.name,
            returnReason: data.returnReason,
            warehouseCode: data.warehouseId,
            estimatedBoxes: data.packages?.length ?? null,
            preferredPickupDate: data.preferredPickupDate ?? null,
            recordVersion: data.recordVersion,
        });
        return { dispatchId, status };
    }

    /** Same decision as the SQL one for the stops this double can hold: the single stop of the RMA is created, then updated. */
    async applyFromRma(data: RmaPickupRequestedData, options: TransactionOptions = {}): Promise<RmaPickupOutcome> {
        const existing = this.records.find((record) => record.rmaId === data.rmaId);
        if (!existing) return { kind: 'created', ...(await this.createFromRma(data)) };
        const previousStatus = existing.status;
        existing.status = data.pickupAddress.location ? 'pickup_scheduled' : 'address_review';
        existing.address = data.pickupAddress.line;
        existing.hasCoordinates = data.pickupAddress.location !== undefined;
        existing.contactName = data.contact.name;
        existing.returnReason = data.returnReason;
        existing.warehouseCode = data.warehouseId;
        existing.estimatedBoxes = data.packages?.length ?? existing.estimatedBoxes;
        existing.preferredPickupDate = data.preferredPickupDate ?? null;
        existing.recordVersion = data.recordVersion;
        void options;
        return { kind: 'updated', dispatchId: existing.dispatchId, status: existing.status, previousStatus, version: 0 };
    }

    snapshot(): MemoryPickupRecord[] {
        return structuredClone(this.records);
    }

    restore(snapshot: MemoryPickupRecord[]): void {
        this.records = snapshot;
    }
}

/**
 * The simulator and the in-memory circuit have no complaint cases: an approval is never correlated with one, so a message
 * flows as the RMA flows that did not start from a complaint. The SQL (`RmaAuthorizationService`) has its own specs.
 */
export class MemoryRmaAuthorizationService extends RmaAuthorizationService {
    constructor() {
        super(undefined as never);
    }

    override async correlateApproval(): Promise<null> {
        return null;
    }
}
