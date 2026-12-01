import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import type { MutationOptions } from '../../../../shared/dto/options.dto.js';
import type { MessageEnvelope } from '../../../../plugins/messaging/envelope/message-envelope.js';
import { MessageValidator } from '../../../../plugins/messaging/envelope/message-validator.js';
import { InvalidOutboundMessageException } from '../exceptions/index.js';

/**
 * Correlation of a complaint update (`dispatch.delivery_complaint.updated`): the CRM case and the per-complaint
 * `recordVersion` that orders the updates. The outbox keeps one message per `(crmCaseId, recordVersion)`.
 */
export interface OutboxCorrelation {
    crmCaseId: string;
    recordVersion: number;
}

export interface OutboxEnqueueOptions extends MutationOptions {
    /** Only for complaint updates; it must match `data.crmCaseId` and `data.recordVersion` of the envelope. */
    correlation?: OutboxCorrelation;
}

/**
 * Producer side of the outbox. A business service calls `enqueue` inside the same transaction that
 * changes its own data (`{ manager }`), so the message exists if and only if the change committed.
 * Publishing happens later, in `OutboxPublisherService`.
 */
@Injectable()
export class OutboxService {
    constructor(
        @InjectDataSource() private readonly dataSource: DataSource,
        private readonly validator: MessageValidator,
    ) {}

    /**
     * Queues a message for publication. Returns `false` (nothing written) if a message with the
     * same `messageId` was already queued, or, for a complaint update, one with the same
     * `(crmCaseId, recordVersion)`, so a retried business operation never duplicates it.
     * Throws `InvalidOutboundMessageException` when the message does not match the schema of its topic
     * or its correlation does not match the envelope.
     */
    async enqueue(envelope: MessageEnvelope, options?: OutboxEnqueueOptions): Promise<boolean> {
        // Only what Despachos itself publishes goes through the outbox: queuing an incoming topic
        // (`inventory.*`, ...) would publish a forged message to a topic this service also consumes.
        if (envelope.source !== 'dispatch' || !envelope.type.startsWith('dispatch.')) {
            throw new InvalidOutboundMessageException(envelope.type, [
                {
                    path: '/source',
                    message: 'Only messages from source "dispatch" with a "dispatch.*" type can be queued.',
                    keyword: 'outboxScope',
                },
            ]);
        }
        const result = this.validator.validate(envelope.type, envelope);
        if (!result.valid) throw new InvalidOutboundMessageException(envelope.type, result.errors);

        const correlation = options?.correlation;
        if (correlation) this.assertCorrelation(envelope, correlation);

        const runner = options?.manager ?? this.dataSource.manager;
        // `ON CONFLICT DO NOTHING` without a target covers both unique keys: `message_id` and `(crm_case_id, record_version)`.
        const rows: { message_id: string }[] = await runner.query(
            `INSERT INTO outbound_messages (message_id, type, payload, crm_case_id, record_version)
             VALUES ($1, $2, $3::jsonb, $4, $5)
             ON CONFLICT DO NOTHING
             RETURNING message_id`,
            [
                envelope.messageId,
                envelope.type,
                JSON.stringify(envelope),
                correlation?.crmCaseId ?? null,
                correlation?.recordVersion ?? null,
            ],
        );
        return rows.length > 0;
    }

    /**
     * The columns must be the very values the consumer reads from the payload, or the ordering would lie. The schema of the
     * topic already makes `recordVersion` an integer >= 1 and bounds `crmCaseId`, so equality covers them; only a blank
     * case id gets past the schema and the `chk_outbound_messages_crm_correlation` check would reject it later with a 500.
     */
    private assertCorrelation(envelope: MessageEnvelope, correlation: OutboxCorrelation): void {
        const data = envelope.data;
        const problems: { path: string; message: string; keyword: string }[] = [];
        if (correlation.crmCaseId.trim().length === 0) {
            problems.push({ path: '/correlation/crmCaseId', message: 'Must not be blank.', keyword: 'outboxCorrelation' });
        }
        if (data['crmCaseId'] !== correlation.crmCaseId || data['recordVersion'] !== correlation.recordVersion) {
            problems.push({
                path: '/correlation',
                message: 'Must match data.crmCaseId and data.recordVersion of the message.',
                keyword: 'outboxCorrelation',
            });
        }
        if (problems.length > 0) throw new InvalidOutboundMessageException(envelope.type, problems);
    }
}
