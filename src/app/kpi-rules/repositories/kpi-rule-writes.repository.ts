import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { mapRule, ruleColumns, type KpiRule, type KpiRuleRow } from '../domain/kpi-rule.js';

export interface NewKpiRuleVersion {
    kpiId: number;
    deliveryZoneId: number | null;
    createdBy: number;
    targetValue: number;
    criticalValue: number;
    minSample: number;
    evaluationWindowDays: number;
    alertCountThreshold: number | null;
    alertWindowDays: number | null;
    changeReason: string;
    exceptionJustification: string | null;
    validFrom: string;
}

export interface KpiRuleEditorRow {
    id: number;
    kpiCode: string;
    user: { id: number; username: string | null };
    role: string;
    grantedBy: { id: number; username: string | null };
    grantReason: string;
    grantedAt: Date;
    revokedBy: { id: number; username: string | null } | null;
    revokeReason: string | null;
    revokedAt: Date | null;
}

export interface EditorCandidate {
    userId: number;
    role: string;
    active: boolean;
}

const EDITOR_SELECT = `
    SELECT e.kpi_rule_editor_id, k.code AS kpi_code, e.user_id, u.username, r.name AS role,
           e.granted_by, gu.username AS granted_by_username, e.grant_reason, e.granted_at,
           e.revoked_by, ru.username AS revoked_by_username, e.revoke_reason, e.revoked_at
      FROM kpi_rule_editors e
      JOIN kpis k ON k.kpi_id = e.kpi_id
      JOIN users u ON u.user_id = e.user_id
      JOIN roles r ON r.role_id = u.role_id
      LEFT JOIN users gu ON gu.user_id = e.granted_by
      LEFT JOIN users ru ON ru.user_id = e.revoked_by`;

function toEditor(row: Record<string, unknown>): KpiRuleEditorRow {
    return {
        id: Number(row.kpi_rule_editor_id),
        kpiCode: String(row.kpi_code),
        user: { id: Number(row.user_id), username: (row.username as string | null) ?? null },
        role: String(row.role),
        grantedBy: { id: Number(row.granted_by), username: (row.granted_by_username as string | null) ?? null },
        grantReason: String(row.grant_reason),
        grantedAt: new Date(row.granted_at as string),
        revokedBy: row.revoked_by === null ? null : { id: Number(row.revoked_by), username: (row.revoked_by_username as string | null) ?? null },
        revokeReason: (row.revoke_reason as string | null) ?? null,
        revokedAt: row.revoked_at === null ? null : new Date(row.revoked_at as string),
    };
}

/**
 * Writes of the rules of the indicators and of who may edit them (ST-388.2). The database enforces the rule history (a trigger of
 * ST-388.1 closes the open version, orders concurrent writers and refuses past starts), so each write is one statement.
 */
@Injectable()
export class KpiRuleWritesRepository {
    constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

    async zoneExists(zoneId: number): Promise<boolean> {
        const rows: unknown[] = await this.dataSource.query('SELECT 1 FROM delivery_zones WHERE delivery_zone_id = $1 AND deleted_at IS NULL', [zoneId]);
        return rows.length > 0;
    }

    /** The version of the indicator and scope that has no end date yet. */
    async findOpenRule(code: string, zoneId: number | null): Promise<KpiRule | null> {
        const rows: KpiRuleRow[] = await this.dataSource.query(
            `SELECT ${ruleColumns('v', '')}
               FROM kpi_rule_versions v JOIN kpis k ON k.kpi_id = v.kpi_id
              WHERE k.code = $1 AND v.delivery_zone_id IS NOT DISTINCT FROM $2::int AND v.valid_to IS NULL`,
            [code, zoneId],
        );
        return rows.length === 0 ? null : mapRule(rows[0]!);
    }

    async findRuleById(id: number): Promise<KpiRule | null> {
        const rows: KpiRuleRow[] = await this.dataSource.query(`SELECT ${ruleColumns('v', '')} FROM kpi_rule_versions v WHERE v.kpi_rule_version_id = $1`, [id]);
        return rows.length === 0 ? null : mapRule(rows[0]!);
    }

    /** Inserts the version; the trigger closes the open one and links `previous_version_id`. Returns the new id. */
    async insertVersion(rule: NewKpiRuleVersion): Promise<number> {
        const rows: { kpi_rule_version_id: number }[] = await this.dataSource.query(
            `INSERT INTO kpi_rule_versions (kpi_id, delivery_zone_id, created_by, target_value, critical_value, min_sample, evaluation_window_days,
                                            alert_count_threshold, alert_window_days, change_reason, exception_justification, valid_from)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::date)
             RETURNING kpi_rule_version_id`,
            [rule.kpiId, rule.deliveryZoneId, rule.createdBy, rule.targetValue, rule.criticalValue, rule.minSample, rule.evaluationWindowDays,
                rule.alertCountThreshold, rule.alertWindowDays, rule.changeReason, rule.exceptionJustification, rule.validFrom],
        );
        return Number(rows[0]!.kpi_rule_version_id);
    }

    /** Closes the open version without replacing it. Returns its id, or `null` when it was closed meanwhile. */
    async closeOpenRule(code: string, zoneId: number | null, validTo: string, actorId: number, reason: string): Promise<number | null> {
        // TypeORM answers UPDATE ... RETURNING with [rows, affectedCount].
        const [rows]: [{ kpi_rule_version_id: number }[], number] = await this.dataSource.query(
            `UPDATE kpi_rule_versions v
                SET valid_to = $3::date, closed_by = $4, closed_at = NOW(), close_reason = $5
               FROM kpis k
              WHERE k.kpi_id = v.kpi_id AND k.code = $1 AND v.delivery_zone_id IS NOT DISTINCT FROM $2::int AND v.valid_to IS NULL
              RETURNING v.kpi_rule_version_id`,
            [code, zoneId, validTo, actorId, reason],
        );
        return rows.length === 0 ? null : Number(rows[0]!.kpi_rule_version_id);
    }

    async hasActiveEditorGrant(userId: number, code: string): Promise<boolean> {
        const rows: unknown[] = await this.dataSource.query(
            'SELECT 1 FROM kpi_rule_editors e JOIN kpis k ON k.kpi_id = e.kpi_id WHERE e.user_id = $1 AND k.code = $2 AND e.revoked_at IS NULL',
            [userId, code],
        );
        return rows.length > 0;
    }

    async findGrantedCodes(userId: number): Promise<string[]> {
        const rows: { code: string }[] = await this.dataSource.query(
            'SELECT k.code FROM kpi_rule_editors e JOIN kpis k ON k.kpi_id = e.kpi_id WHERE e.user_id = $1 AND e.revoked_at IS NULL ORDER BY k.kpi_id',
            [userId],
        );
        return rows.map((row) => row.code);
    }

    /** The user with the name of their role, or `null` when it does not exist or was deleted. */
    async findEditorCandidate(userId: number): Promise<EditorCandidate | null> {
        const rows: { user_id: number; role: string; active: boolean }[] = await this.dataSource.query(
            'SELECT u.user_id, r.name AS role, u.active FROM users u JOIN roles r ON r.role_id = u.role_id WHERE u.user_id = $1 AND u.deleted_at IS NULL',
            [userId],
        );
        return rows.length === 0 ? null : { userId: Number(rows[0]!.user_id), role: rows[0]!.role, active: rows[0]!.active };
    }

    async insertEditor(kpiId: number, userId: number, grantedBy: number, reason: string): Promise<number> {
        const rows: { kpi_rule_editor_id: number }[] = await this.dataSource.query(
            'INSERT INTO kpi_rule_editors (kpi_id, user_id, granted_by, grant_reason) VALUES ($1, $2, $3, $4) RETURNING kpi_rule_editor_id',
            [kpiId, userId, grantedBy, reason],
        );
        return Number(rows[0]!.kpi_rule_editor_id);
    }

    async findEditorById(id: number): Promise<KpiRuleEditorRow | null> {
        const rows: Record<string, unknown>[] = await this.dataSource.query(`${EDITOR_SELECT} WHERE e.kpi_rule_editor_id = $1`, [id]);
        return rows.length === 0 ? null : toEditor(rows[0]!);
    }

    async findEditors(filter: { kpiCode: string | null; userId: number | null; includeRevoked: boolean }): Promise<KpiRuleEditorRow[]> {
        const rows: Record<string, unknown>[] = await this.dataSource.query(
            `${EDITOR_SELECT}
              WHERE ($1::text IS NULL OR k.code = $1) AND ($2::int IS NULL OR e.user_id = $2) AND ($3::boolean OR e.revoked_at IS NULL)
              ORDER BY e.granted_at DESC, e.kpi_rule_editor_id DESC`,
            [filter.kpiCode, filter.userId, filter.includeRevoked],
        );
        return rows.map(toEditor);
    }

    /** Revokes a permission in force. Returns whether it changed one: `false` when it was already revoked. */
    async revokeEditor(id: number, revokedBy: number, reason: string): Promise<boolean> {
        const [rows]: [unknown[], number] = await this.dataSource.query(
            'UPDATE kpi_rule_editors SET revoked_by = $2, revoked_at = NOW(), revoke_reason = $3 WHERE kpi_rule_editor_id = $1 AND revoked_at IS NULL RETURNING kpi_rule_editor_id',
            [id, revokedBy, reason],
        );
        return rows.length > 0;
    }
}
