import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { REQUEUE_BATCH_DEFAULT } from '../dto/requeue-outbound-messages.dto.js';
import { RequeuedOutboundMessageDto } from '../dto/requeued-outbound-message.dto.js';
import { RequeuedOutboundMessagesBatchDto } from '../dto/requeued-outbound-messages-batch.dto.js';
import { OutboundMessageNotFailedException, OutboundMessageNotFoundException } from '../exceptions/index.js';

interface OutboxRow {
    message_id: string;
    type: string;
    status: string;
    attempts: number;
    last_error: string | null;
}

/**
 * ST-299.3 (ES-299) — authorized reprocess of an outbound message that gave up. The publisher leaves a message `failed` when the
 * broker refuses it for good (a topic that does not exist, a role that is missing) or when it kept failing for the whole window;
 * nothing retries it from then on. Once the cause is fixed, a coordinator requeues it here.
 *
 * The message is **the same one** (same `messageId`, same payload): consumers deduplicate by `messageId`, and complaint updates also
 * by `recordVersion`, so a reprocess never duplicates a state at CRM and an update that goes out late never reverts a newer one.
 * It goes back to `pending`, due now, with its attempts at 0; `last_error` stays as history. It keeps its original `created_at`,
 * so if the cause is still there it gives up again within seconds (the window counts from creation) instead of retrying for hours.
 *
 * The row is locked while it is read and changed, so two requeues of the same message are serialized: the second finds it
 * `pending` and is refused. Who did it is recorded by the audit trail of administrative actions (`@AuditAction` on the handler).
 */
@Injectable()
export class OutboundMessageRequeueService {
    constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

    async requeue(messageId: string): Promise<RequeuedOutboundMessageDto> {
        return await this.dataSource.transaction(async (manager) => {
            const [message]: OutboxRow[] = await manager.query(
                `SELECT message_id, type, status, attempts, last_error FROM outbound_messages WHERE message_id = $1 FOR UPDATE`,
                [messageId],
            );
            if (!message) throw new OutboundMessageNotFoundException();
            if (message.status !== 'failed') throw new OutboundMessageNotFailedException(message.status);

            // An UPDATE ... RETURNING comes back as [rows, affectedCount] with the postgres driver.
            const [[requeued]]: [{ requeued_at: Date }[], number] = await manager.query(
                `UPDATE outbound_messages
                    SET status = 'pending', attempts = 0, next_attempt_at = NOW()
                  WHERE message_id = $1
              RETURNING NOW() AS requeued_at`,
                [messageId],
            );
            return {
                messageId: message.message_id,
                type: message.type,
                status: 'pending',
                previousAttempts: message.attempts,
                lastError: message.last_error,
                requeuedAt: requeued.requeued_at,
            };
        });
    }

    /**
     * Reprocess of every message that gave up for the same cause (a topic that did not exist yet, a role granted late): the oldest
     * `failed` ones, optionally of one `type`, up to `limit`. It does exactly what {@link requeue} does to each, in one transaction,
     * oldest first so the updates of one complaint go out in the order they were written (CRM also keeps the highest `recordVersion`).
     *
     * `SKIP LOCKED` makes a concurrent batch (or an individual requeue) take the rows the other one is not holding, so no message is
     * requeued twice; `remaining` counts what is still `failed` after this call. Nothing `failed` is not an error: `requeued` is 0.
     */
    async requeueBatch(filter: { type?: string; limit?: number }): Promise<RequeuedOutboundMessagesBatchDto> {
        const limit = filter.limit ?? REQUEUE_BATCH_DEFAULT;
        const type = filter.type ?? null;
        return await this.dataSource.transaction(async (manager) => {
            const picked: OutboxRow[] = await manager.query(
                `SELECT message_id, type, status, attempts, last_error
                   FROM outbound_messages
                  WHERE status = 'failed' AND ($1::varchar IS NULL OR type = $1)
                  ORDER BY created_at, message_id
                  LIMIT $2
                    FOR UPDATE SKIP LOCKED`,
                [type, limit],
            );

            let requeuedAt = new Date();
            if (picked.length > 0) {
                const [[stamp]]: [{ requeued_at: Date }[], number] = await manager.query(
                    `UPDATE outbound_messages
                        SET status = 'pending', attempts = 0, next_attempt_at = NOW()
                      WHERE message_id = ANY($1::uuid[]) AND status = 'failed'
                  RETURNING NOW() AS requeued_at`,
                    [picked.map((row) => row.message_id)],
                );
                requeuedAt = stamp.requeued_at;
            }

            const [{ remaining }]: { remaining: string }[] = await manager.query(
                `SELECT COUNT(*) AS remaining FROM outbound_messages WHERE status = 'failed' AND ($1::varchar IS NULL OR type = $1)`,
                [type],
            );
            return {
                requeued: picked.length,
                remaining: Number(remaining),
                requeuedAt,
                messages: picked.map((row) => ({ messageId: row.message_id, type: row.type, previousAttempts: row.attempts, lastError: row.last_error })),
            };
        });
    }
}
