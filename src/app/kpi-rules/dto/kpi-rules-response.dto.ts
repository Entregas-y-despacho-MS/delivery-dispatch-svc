import { ApiExtraModels, ApiProperty, getSchemaPath } from '@nestjs/swagger';
import { KpiBetterDirection, KpiStatus, KpiStatusReason } from '../domain/kpi-status.js';

export class KpiRuleDto {
    @ApiProperty({ type: 'integer', description: 'Version of the rule. Every status computed from it carries this id, so the API, the web and the export show the same version' })
    ruleVersionId!: number;

    @ApiProperty({ type: 'integer', nullable: true, description: 'Delivery zone of the exception; null is the global rule' })
    deliveryZoneId!: number | null;

    @ApiProperty({ type: 'number', format: 'double', minimum: 0, maximum: 99999999.99, description: 'On target: at least (higher is better) or at most (lower is better) this value, in the unit of the indicator' })
    targetValue!: number;

    @ApiProperty({ type: 'number', format: 'double', minimum: 0, maximum: 99999999.99, description: 'Critical limit, on the worse side of the target: critical beyond it, warning between both. Equal to the target means no warning band' })
    criticalValue!: number;

    @ApiProperty({ type: 'integer', minimum: 1, description: 'Smallest sample that is judged against the target; below it the status is «Sin datos»' })
    minSample!: number;

    @ApiProperty({ type: 'integer', minimum: 1, description: 'Days the indicator is evaluated over' })
    evaluationWindowDays!: number;

    @ApiProperty({ type: 'integer', nullable: true, minimum: 1, description: 'Optional extra alert: this many events within `alertWindowDays`. A count of events, never a value of the indicator' })
    alertCountThreshold!: number | null;

    @ApiProperty({ type: 'integer', nullable: true, minimum: 1, description: 'Days of the extra alert window; null when there is no extra alert' })
    alertWindowDays!: number | null;

    @ApiProperty({ type: String, description: 'Why this version was created' })
    changeReason!: string;

    @ApiProperty({ type: String, nullable: true, description: 'Why the zone needs its own rule; only exceptions have it' })
    exceptionJustification!: string | null;

    @ApiProperty({ type: String, format: 'date', description: 'First Bolivia day (YYYY-MM-DD) the version is in force' })
    validFrom!: string;

    @ApiProperty({ type: String, format: 'date', nullable: true, description: 'First Bolivia day (YYYY-MM-DD) it is no longer in force; null while it is open. A version replaced before its first day has an empty range (validTo = validFrom) and never applied' })
    validTo!: string | null;
}

@ApiExtraModels(KpiRuleDto)
export class KpiRuleItemDto {
    @ApiProperty({ type: String, example: 'delivery_promise_compliance', description: 'Stable code of the indicator. Its formula, direction, unit and population are fixed, not editable fields' })
    code!: string;

    @ApiProperty({ type: String, description: 'Label of the indicator' })
    name!: string;

    @ApiProperty({ enum: KpiBetterDirection, description: 'Which way the value improves. Fixed per indicator' })
    betterDirection!: KpiBetterDirection;

    @ApiProperty({ type: String, enum: ['percent', 'per_100_vehicle_days', 'days'], description: 'Unit of the value. Fixed per indicator' })
    unit!: string;

    @ApiProperty({ allOf: [{ $ref: getSchemaPath(KpiRuleDto) }], nullable: true, description: 'Rule in force on `day`; null means the indicator is only informative' })
    rule!: KpiRuleDto | null;
}

export class KpiRulesListDto {
    @ApiProperty({ type: String, format: 'date', description: 'Bolivia day the rules were read for' })
    day!: string;

    @ApiProperty({ type: 'integer', nullable: true, description: 'Zone the rules were read for; null is the global scope' })
    zoneId!: number | null;

    @ApiProperty({ type: () => [KpiRuleItemDto], description: 'The seven indicators, in a fixed order' })
    items!: KpiRuleItemDto[];
}

export class KpiRuleActorDto {
    @ApiProperty({ type: 'integer', description: 'User ID' })
    id!: number;

    @ApiProperty({ type: String, nullable: true, description: 'Username; null if the user no longer exists' })
    username!: string | null;
}

@ApiExtraModels(KpiRuleDto, KpiRuleActorDto)
export class KpiRuleHistoryEntryDto {
    @ApiProperty({ type: () => KpiRuleDto, description: 'The rule this entry created (the new rule)' })
    rule!: KpiRuleDto;

    @ApiProperty({ allOf: [{ $ref: getSchemaPath(KpiRuleDto) }], nullable: true, description: 'The rule it replaced, same indicator and scope (the previous rule); null for the first one' })
    previous!: KpiRuleDto | null;

    @ApiProperty({ type: 'integer', nullable: true, description: 'ID of the replaced version' })
    previousVersionId!: number | null;

    @ApiProperty({ type: () => KpiRuleActorDto, description: 'Who set the rule' })
    createdBy!: KpiRuleActorDto;

    @ApiProperty({ type: String, format: 'date-time', description: 'When the rule was set (UTC)' })
    createdAt!: Date;

    @ApiProperty({ allOf: [{ $ref: getSchemaPath(KpiRuleActorDto) }], nullable: true, description: 'Who closed it (replacing or retiring it); null while open' })
    closedBy!: KpiRuleActorDto | null;

    @ApiProperty({ type: String, format: 'date-time', nullable: true, description: 'When it was closed (UTC); null while open' })
    closedAt!: Date | null;

    @ApiProperty({ type: String, nullable: true, description: 'Why it was closed; null while open' })
    closeReason!: string | null;
}

export class KpiRuleHistoryDto {
    @ApiProperty({ type: String, description: 'Code of the indicator' })
    code!: string;

    @ApiProperty({ type: () => [KpiRuleHistoryEntryDto], description: 'Every version, newest first: nothing is ever rewritten or deleted' })
    entries!: KpiRuleHistoryEntryDto[];
}

export class KpiRuleRetiredDto {
    @ApiProperty({ type: String, description: 'Code of the indicator' })
    code!: string;

    @ApiProperty({ type: 'integer', nullable: true, description: 'Zone of the retired exception; null is the global rule' })
    deliveryZoneId!: number | null;

    @ApiProperty({ type: 'integer', description: 'Version that was closed' })
    ruleVersionId!: number;

    @ApiProperty({ type: String, format: 'date', description: 'First Bolivia day the rule is no longer in force. From then on the indicator is only informative in that scope, unless a new version is set' })
    validTo!: string;
}

@ApiExtraModels(KpiRuleActorDto)
export class KpiRuleEditorDto {
    @ApiProperty({ type: 'integer', description: 'Permission ID' })
    id!: number;

    @ApiProperty({ type: String, description: 'Code of the indicator whose rules the user may edit' })
    kpiCode!: string;

    @ApiProperty({ type: () => KpiRuleActorDto, description: 'User who may edit' })
    user!: KpiRuleActorDto;

    @ApiProperty({ type: String, description: 'Current role of that user' })
    role!: string;

    @ApiProperty({ type: () => KpiRuleActorDto, description: 'Who granted it' })
    grantedBy!: KpiRuleActorDto;

    @ApiProperty({ type: String, description: 'Why it was granted' })
    grantReason!: string;

    @ApiProperty({ type: String, format: 'date-time', description: 'When it was granted (UTC)' })
    grantedAt!: Date;

    @ApiProperty({ allOf: [{ $ref: getSchemaPath(KpiRuleActorDto) }], nullable: true, description: 'Who revoked it; null while in force' })
    revokedBy!: KpiRuleActorDto | null;

    @ApiProperty({ type: String, nullable: true, description: 'Why it was revoked; null while in force' })
    revokeReason!: string | null;

    @ApiProperty({ type: String, format: 'date-time', nullable: true, description: 'When it was revoked (UTC); null while in force' })
    revokedAt!: Date | null;
}

export class KpiRuleMyPermissionsDto {
    @ApiProperty({ type: Boolean, description: 'true for the administrator and root: they edit the rules of every indicator without a permission' })
    canEditAll!: boolean;

    @ApiProperty({ type: [String], description: 'Codes of the indicators this user may edit through a permission in force. Empty when `canEditAll` is true' })
    kpiCodes!: string[];
}

@ApiExtraModels(KpiRuleDto)
export class KpiEvaluationDto {
    @ApiProperty({ type: String, description: 'Code of the indicator' })
    code!: string;

    @ApiProperty({ enum: KpiBetterDirection, description: 'Which way the value improves' })
    betterDirection!: KpiBetterDirection;

    @ApiProperty({ type: String, format: 'date', description: 'Bolivia day whose rule was used' })
    day!: string;

    @ApiProperty({ type: 'integer', nullable: true, description: 'Zone asked for; null is the global scope' })
    zoneId!: number | null;

    @ApiProperty({ type: 'number', format: 'double', nullable: true, description: 'The value that was judged, as received' })
    value!: number | null;

    @ApiProperty({ type: 'integer', description: 'The sample that was judged, as received' })
    sample!: number;

    @ApiProperty({ enum: KpiStatus, description: 'on_target (En meta, green), warning (Alerta, amber), critical (Crítico, red), no_data (Sin datos, grey) or informative (Informativo, blue)' })
    status!: KpiStatus;

    @ApiProperty({ type: String, example: 'En meta', description: 'Text of the status: it is never conveyed by colour alone' })
    label!: string;

    @ApiProperty({ type: String, enum: Object.values(KpiStatusReason), nullable: true, description: 'Why the status is Sin datos or Informativo; null when the value was judged' })
    reason!: string | null;

    @ApiProperty({ type: String, nullable: true, description: 'Cause the indicator gave for its N/D, when there is one' })
    detail!: string | null;

    @ApiProperty({ type: 'integer', nullable: true, description: 'Version of the rule that decided; null when there was none' })
    ruleVersionId!: number | null;

    @ApiProperty({ allOf: [{ $ref: getSchemaPath(KpiRuleDto) }], nullable: true, description: 'The rule that decided; null when there was none' })
    rule!: KpiRuleDto | null;
}
