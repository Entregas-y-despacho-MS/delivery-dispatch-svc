import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DataSource } from 'typeorm';
import type { CrmComplaintConsumer } from '../simulator/complaint-updates-crm.js';
import type { InventoryReturnsSimulator, InventoryReturnState } from '../simulator/inventory-returns.js';
import type { Complaint } from './complaint-crm-journey.js';

/**
 * Execution report of a return: every message exchanged with its correlated ids, and the final state in Despachos, in the
 * simulated Inventory and in the simulated CRM. It is built only from an allow list of fields (ids, versions, coded states
 * and reasons), so it cannot carry personal data, free texts or evidence whatever the messages contain.
 */
const CORRELATION = [
    'crmCaseId', 'complaintId', 'dispatchId', 'authorizationRequestId', 'rmaId', 'pickupDispatchId', 'receiptId',
    'cancellationRequestId', 'referenceId', 'salesOrderId',
] as const;

export interface TrailEntry {
    from: string;
    to: string;
    topic: string;
    messageId: string;
    version: number | null;
    /** Coded state, result or next step the message carries. */
    detail: string | null;
    reasonCode: string | null;
    /** What the receiver did with it. */
    outcome: string;
    correlation: Record<string, string | number>;
}

export class MessageTrail {
    readonly entries: TrailEntry[] = [];

    record(from: string, to: string, topic: string, envelope: unknown, outcome: string): void {
        const message = envelope as { messageId?: string; data?: Record<string, unknown> };
        const data = message.data ?? {};
        const correlation: Record<string, string | number> = {};
        for (const name of CORRELATION) {
            const value = data[name];
            if (typeof value === 'string' || typeof value === 'number') correlation[name] = value;
        }
        const text = (...names: string[]) => names.map((name) => data[name]).find((value) => typeof value === 'string') as string | undefined;
        const version = data.recordVersion ?? data.caseVersion;
        this.entries.push({
            from, to, topic,
            messageId: message.messageId ?? '',
            version: typeof version === 'number' ? version : null,
            detail: text('status', 'result', 'nextStep', 'decision') ?? null,
            reasonCode: text('reasonCode') ?? null,
            outcome,
            correlation,
        });
    }

    /** The messages tied to one complaint by any of its ids, in the order they were exchanged. */
    of(complaint: Complaint): TrailEntry[] {
        const ids = new Set<string | number>([
            complaint.crmCaseId, complaint.rmaId, ...(complaint.authorizationRequestId ? [complaint.authorizationRequestId] : []),
        ]);
        return this.entries.filter((entry) => Object.values(entry.correlation).some((value) => ids.has(value)));
    }
}

export interface DispatchReturnState {
    /** `investigation_status/verdict/authorization_status` of the complaint case. */
    case: string;
    pickups: { status: string; collected: boolean; arrivedAtWarehouse: boolean; batch: string | null }[];
    receipts: string[];
    /** The delivered dispatch of the complaint and, when it travelled in a route, that route and its other open stop. */
    original: { dispatch: string; batch: string | null; otherStops: string[] };
    /** Messages of the return still waiting in the outbox. */
    unsent: number;
}

export interface CrmReturnState {
    current: string | null;
    timeline: string[];
}

export interface ReturnFinalState {
    dispatch: DispatchReturnState;
    inventory: InventoryReturnState | null;
    crm: CrmReturnState;
}

export async function dispatchStateOf(db: DataSource, complaint: Complaint): Promise<DispatchReturnState> {
    const [row] = await db.query(
        `SELECT investigation_status, verdict, authorization_status FROM delivery_complaint_cases WHERE delivery_complaint_case_id = $1`,
        [complaint.complaintId],
    );
    const pickups = await db.query(
        `SELECT s.name AS status, d.custody_received_at IS NOT NULL AS collected, d.arrived_at_warehouse_at IS NOT NULL AS arrived, b.status AS batch
           FROM dispatches d
           JOIN dispatch_statuses s USING (dispatch_status_id)
           JOIN dispatch_types t USING (dispatch_type_id)
           LEFT JOIN route_batches b ON b.route_batch_id = d.route_batch_id
          WHERE d.source_order_ref = $1 AND t.name = 'warehouse_return_pickup' ORDER BY d.dispatch_id`,
        [complaint.rmaId],
    );
    const receipts = await db.query(
        `SELECT result || '/' || status AS r FROM warehouse_receipts WHERE reference_id = $1 ORDER BY receipt_id`, [complaint.rmaId],
    );
    const [original] = await db.query(
        `SELECT s.name AS status, d.route_batch_id, b.status AS batch FROM dispatches d JOIN dispatch_statuses s USING (dispatch_status_id)
           LEFT JOIN route_batches b ON b.route_batch_id = d.route_batch_id WHERE d.dispatch_id = $1`,
        [complaint.dispatchId],
    );
    const others = await db.query(
        `SELECT s.name AS status FROM dispatches d JOIN dispatch_statuses s USING (dispatch_status_id)
          WHERE d.route_batch_id = $1 AND d.dispatch_id <> $2 ORDER BY d.dispatch_id`,
        [original.route_batch_id, complaint.dispatchId],
    );
    const [{ unsent }] = await db.query(
        `SELECT count(*)::int AS unsent FROM outbound_messages WHERE status <> 'sent' AND (payload->'data'->>'crmCaseId' = $1 OR payload->'data'->>'rmaId' = $2)`,
        [complaint.crmCaseId, complaint.rmaId],
    );
    return {
        case: `${row.investigation_status}/${row.verdict ?? '-'}/${row.authorization_status ?? '-'}`,
        pickups: pickups.map((p: { status: string; collected: boolean; arrived: boolean; batch: string | null }) => (
            { status: p.status, collected: p.collected, arrivedAtWarehouse: p.arrived, batch: p.batch }
        )),
        receipts: receipts.map((r: { r: string }) => r.r),
        original: { dispatch: original.status, batch: original.batch, otherStops: others.map((o: { status: string }) => o.status) },
        unsent,
    };
}

export async function finalStateOf(
    db: DataSource, complaint: Complaint, inventory: InventoryReturnsSimulator, crm: CrmComplaintConsumer,
): Promise<ReturnFinalState> {
    return {
        dispatch: await dispatchStateOf(db, complaint),
        inventory: inventory.stateOf(complaint.complaintId),
        crm: {
            current: (crm.current(complaint.crmCaseId)?.status) ?? null,
            timeline: crm.timeline(complaint.crmCaseId).map((data) => `${data.recordVersion}:${data.status}`),
        },
    };
}

export interface ReportScenario {
    name: string;
    complaint: Complaint;
    final: ReturnFinalState;
    messages: TrailEntry[];
}

export class ReturnReport {
    readonly scenarios: ReportScenario[] = [];
    /** Criteria the application does not meet today, with what was observed. */
    readonly unmet: { criterion: string; observed: string }[] = [];
    /** Behaviour seen in the run that is outside these criteria and worth a look; the suite does not assert it. */
    readonly observations: string[] = [];

    render(title: string, run: string): string {
        const lines = [`# ${title}`, '', `Ejecución ${run}. Escenarios con estado final verificado: ${this.scenarios.length}.`, ''];
        lines.push('## Criterios que NO se cumplen hoy', '');
        if (this.unmet.length === 0) lines.push('Esta ejecución no los comprueba: ver el reporte de la suite con el bus en memoria.');
        for (const item of this.unmet) lines.push(`- ${item.criterion} Observado: ${item.observed}`);
        if (this.observations.length > 0) {
            lines.push('', '## Observaciones fuera de los criterios', '', ...this.observations.map((text) => `- ${text}`));
        }
        for (const scenario of this.scenarios) {
            const { complaint, final } = scenario;
            const ids = {
                crmCaseId: complaint.crmCaseId, complaintId: complaint.complaintId, dispatchId: complaint.dispatchId,
                authorizationRequestId: complaint.authorizationRequestId, rmaId: final.inventory?.rmaId ?? undefined,
                pickupDispatchId: complaint.pickupDispatchId, receiptId: complaint.receiptId,
            };
            lines.push('', `## ${scenario.name}`, '');
            lines.push(`IDs: ${Object.entries(ids).filter(([, value]) => value !== undefined).map(([name, value]) => `${name}=${value}`).join(', ')}`, '');
            lines.push('| # | De → A | Tópico | messageId | v | estado/resultado | causal | efecto | correlación |', '|---|---|---|---|---|---|---|---|---|');
            scenario.messages.forEach((m, index) => {
                const refs = Object.entries(m.correlation).map(([name, value]) => `${name}=${value}`).join('; ');
                lines.push(`| ${index + 1} | ${m.from} → ${m.to} | ${m.topic} | ${m.messageId} | ${m.version ?? ''} | ${m.detail ?? ''} | ${m.reasonCode ?? ''} | ${m.outcome} | ${refs} |`);
            });
            lines.push('', 'Estado final:', '', `- Despachos: \`${JSON.stringify(final.dispatch)}\``);
            lines.push(`- Inventarios simulado: \`${JSON.stringify(final.inventory)}\``);
            lines.push(`- CRM simulado: \`${JSON.stringify(final.crm)}\``);
        }
        return `${lines.join('\n')}\n`;
    }

    /** Written only when asked for (`RMA_FLOW_REPORT_DIR`): the report is evidence of a run, not a file of the repository. */
    write(fileName: string, content: string): string | null {
        const directory = process.env.RMA_FLOW_REPORT_DIR;
        if (!directory) return null;
        mkdirSync(directory, { recursive: true });
        const path = join(directory, fileName);
        writeFileSync(path, content, 'utf8');
        return path;
    }
}
