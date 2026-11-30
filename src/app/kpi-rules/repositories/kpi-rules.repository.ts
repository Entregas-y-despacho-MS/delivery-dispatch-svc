import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { mapRule, ruleColumns, type KpiDefinition, type KpiRule, type KpiRuleRow } from '../domain/kpi-rule.js';
import type { KpiBetterDirection } from '../domain/kpi-status.js';

export interface KpiRuleHistoryRow {
    rule: KpiRule;
    /** The version this one replaced, same indicator and scope. */
    previous: KpiRule | null;
    previousVersionId: number | null;
    createdBy: { id: number; username: string | null };
    createdAt: Date;
    closedBy: { id: number; username: string | null } | null;
    closedAt: Date | null;
    closeReason: string | null;
}

const KPI_COLUMNS = 'k.kpi_id, k.code, k.name, k.better_direction, k.unit';

function toKpi(row: Record<string, unknown>): KpiDefinition {
    return { kpiId: Number(row.kpi_id), code: String(row.code), name: String(row.name), betterDirection: row.better_direction as KpiBetterDirection, unit: String(row.unit) };
}

/**
 * Reads of the rules of the indicators (ST-388.2). Raw SQL on purpose: `kpi_rule_in_force` is the one place that decides which
 * rule applies on a day (the zone exception, else the global one), so it is called, not reimplemented. Nothing is built from user text.
 */
@Injectable()
export class KpiRulesRepository {
    constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

    async findKpis(): Promise<KpiDefinition[]> {
        const rows: Record<string, unknown>[] = await this.dataSource.query(`SELECT ${KPI_COLUMNS} FROM kpis k ORDER BY k.kpi_id`);
        return rows.map(toKpi);
    }

    async findKpiByCode(code: string): Promise<KpiDefinition | null> {
        const rows: Record<string, unknown>[] = await this.dataSource.query(`SELECT ${KPI_COLUMNS} FROM kpis k WHERE k.code = $1`, [code]);
        return rows.length === 0 ? null : toKpi(rows[0]!);
    }

    /** Every indicator with the rule in force on `day` for the zone (the global one without a zone); `rule` is `null` when it has none. */
    async findRulesInForce(day: string, zoneId: number | null): Promise<{ kpi: KpiDefinition; rule: KpiRule | null }[]> {
        const rows: KpiRuleRow[] = await this.dataSource.query(
            `SELECT ${KPI_COLUMNS}, ${ruleColumns('r', '')}
               FROM kpis k
               LEFT JOIN LATERAL kpi_rule_in_force(k.code, $1::int, $2::date) r ON TRUE
              ORDER BY k.kpi_id`,
            [zoneId, day],
        );
        return rows.map((row) => ({ kpi: toKpi(row), rule: mapRule(row) }));
    }

    /** Every rule in force on `day`, global or zone exception, that has an extra alert set. Used by the evaluator of the alerts. */
    async findAlertRulesInForce(day: string): Promise<{ kpiId: number; code: string; rule: KpiRule }[]> {
        const rows: KpiRuleRow[] = await this.dataSource.query(
            `SELECT k.kpi_id, k.code, ${ruleColumns('v', '')}
               FROM kpi_rule_versions v
               JOIN kpis k ON k.kpi_id = v.kpi_id
              WHERE v.alert_count_threshold IS NOT NULL AND v.valid_from <= $1::date AND (v.valid_to IS NULL OR $1::date < v.valid_to)
              ORDER BY k.kpi_id, v.delivery_zone_id NULLS FIRST`,
            [day],
        );
        return rows.map((row) => ({ kpiId: Number(row.kpi_id), code: String(row.code), rule: mapRule(row)! }));
    }

    async findRuleInForce(code: string, day: string, zoneId: number | null): Promise<KpiRule | null> {
        const rows: KpiRuleRow[] = await this.dataSource.query(`SELECT ${ruleColumns('r', '')} FROM kpi_rule_in_force($1, $2::int, $3::date) r`, [code, zoneId, day]);
        return rows.length === 0 ? null : mapRule(rows[0]!);
    }

    /** Every version of the indicator, newest first, with who made it and the version it replaced. `zoneId` narrows it to one zone. */
    async findHistory(code: string, zoneId: number | null): Promise<KpiRuleHistoryRow[]> {
        const rows: KpiRuleRow[] = await this.dataSource.query(
            `SELECT ${ruleColumns('v', '')}, ${ruleColumns('p', 'prev_')},
                    v.previous_version_id, v.created_at, v.closed_at, v.close_reason,
                    v.created_by, cu.username AS created_by_username,
                    v.closed_by, cl.username AS closed_by_username
               FROM kpi_rule_versions v
               JOIN kpis k ON k.kpi_id = v.kpi_id
               LEFT JOIN kpi_rule_versions p ON p.kpi_rule_version_id = v.previous_version_id
               LEFT JOIN users cu ON cu.user_id = v.created_by
               LEFT JOIN users cl ON cl.user_id = v.closed_by
              WHERE k.code = $1 AND ($2::int IS NULL OR v.delivery_zone_id = $2::int)
              ORDER BY v.created_at DESC, v.kpi_rule_version_id DESC`,
            [code, zoneId],
        );
        return rows.map((row) => ({
            rule: mapRule(row)!,
            previous: mapRule(row, 'prev_'),
            previousVersionId: row.previous_version_id === null ? null : Number(row.previous_version_id),
            createdBy: { id: Number(row.created_by), username: (row.created_by_username as string | null) ?? null },
            createdAt: new Date(row.created_at as string),
            closedBy: row.closed_by === null ? null : { id: Number(row.closed_by), username: (row.closed_by_username as string | null) ?? null },
            closedAt: row.closed_at === null ? null : new Date(row.closed_at as string),
            closeReason: (row.close_reason as string | null) ?? null,
        }));
    }
}
