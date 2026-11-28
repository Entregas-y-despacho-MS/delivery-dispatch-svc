import { Column, Entity, PrimaryColumn } from 'typeorm';
import { BaseCreatedUpdated } from '../../../../database/entities/base.entity.js';

/**
 * Outbox: messages Despachos must publish to the ERP. A row is written in the same transaction as
 * the event that produces it and published afterwards, so a broker failure never blocks the operation.
 */
@Entity('outbound_messages')
export class OutboundMessage extends BaseCreatedUpdated {
    // Same UUID v7 as `payload.messageId`: the consumers deduplicate by it.
    @PrimaryColumn({ name: 'message_id', type: 'uuid' })
    messageId: string;

    // pending | sent | failed (catalog outbound_message_statuses). `sent` and `failed` are terminal.
    @Column({ name: 'status', type: 'varchar', length: 20 })
    status: string;

    // Event type; it is also the topic the message is published to.
    @Column({ name: 'type', type: 'varchar', length: 100 })
    type: string;

    // The whole message envelope, exactly as it will be published.
    @Column({ name: 'payload', type: 'jsonb' })
    payload: Record<string, unknown>;

    @Column({ name: 'attempts', type: 'int' })
    attempts: number;

    @Column({ name: 'next_attempt_at', type: 'timestamptz' })
    nextAttemptAt: Date;

    // ST-299.2: CRM case an update of a delivery complaint belongs to; null for every other message type.
    // Always set together with `recordVersion` (chk_outbound_messages_crm_correlation).
    @Column({ name: 'crm_case_id', type: 'varchar', length: 64, nullable: true })
    crmCaseId: string | null;

    // ST-299.2: per-complaint counter that orders the updates; unique with `crmCaseId`.
    @Column({ name: 'record_version', type: 'int', nullable: true })
    recordVersion: number | null;

    // ST-299.2: sanitized reason of the last failed publish attempt (no stack, no payload, at most 500 characters).
    @Column({ name: 'last_error', type: 'varchar', length: 500, nullable: true })
    lastError: string | null;
}
