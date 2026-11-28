import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { OutboxService } from '../../../messaging/outbound-messages/services/outbox.service.js';
import { ComplaintCaseNotFoundException, ComplaintUpdateNotQueuedException } from '../exceptions/index.js';
import {
    buildComplaintUpdateEnvelope,
    type ComplaintPublicStatus,
    type ComplaintUpdateCase,
    type ComplaintUpdateExtras,
} from '../utils/complaint-update-message.js';

export interface QueuedComplaintUpdate {
    messageId: string;
    recordVersion: number;
}

/**
 * ST-299.2 (ES-299) — queues `dispatch.delivery_complaint.updated` for a change of a complaint case.
 *
 * It must be called with the `manager` of the transaction that changes the case, **after that transaction holds the case
 * row** (`FOR UPDATE`): the counter is raised with one `UPDATE ... RETURNING`, so two changes of the same case get
 * consecutive `recordVersion`s in the order they commit, and the message is written in that same transaction, so the update
 * exists if and only if the change committed. Publishing happens later, in the outbox publisher; a broker failure never
 * blocks the operation.
 *
 * `recordVersion` is the per-complaint counter that orders the updates. It is raised in the same transaction as the change,
 * so a rollback takes the counter back with it and the versions Dispatch assigns are consecutive (the contract still lets
 * a consumer see gaps). `caseVersion` is CRM's and only correlates.
 */
@Injectable()
export class ComplaintUpdateOutboxService {
    constructor(private readonly outbox: OutboxService) {}

    async record(
        manager: EntityManager,
        complaint: ComplaintUpdateCase,
        status: ComplaintPublicStatus,
        changedAt: Date,
        extras?: ComplaintUpdateExtras,
    ): Promise<QueuedComplaintUpdate> {
        // An UPDATE ... RETURNING comes back as [rows, affectedCount] with the postgres driver.
        const [rows]: [{ outbound_record_version: number }[], number] = await manager.query(
            `UPDATE delivery_complaint_cases
                SET outbound_record_version = outbound_record_version + 1
              WHERE delivery_complaint_case_id = $1
          RETURNING outbound_record_version`,
            [complaint.complaintId],
        );
        if (rows.length === 0) throw new ComplaintCaseNotFoundException();
        const recordVersion = rows[0].outbound_record_version;

        const envelope = buildComplaintUpdateEnvelope(complaint, status, recordVersion, changedAt, extras);
        const queued = await this.outbox.enqueue(envelope, {
            manager,
            correlation: { crmCaseId: complaint.crmCaseId, recordVersion },
        });
        if (!queued) throw new ComplaintUpdateNotQueuedException();
        return { messageId: envelope.messageId, recordVersion };
    }
}
