import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsDateString, IsInt, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import { INT4_MAX } from '../../../shared/constants/int4.js';
import { transformToBoolean } from '../../../shared/utils/transformers.util.js';

const DATE_MESSAGE = (name: string) => `The '${name}' field must be a valid date in YYYY-MM-DD format.`;
const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const MAX_VALUE = 99_999_999.99;
const MAX_WINDOW_DAYS = 366;

/**
 * A new version of the rule of an indicator. Only targets, limits, sample, window and extra alert are editable: the formula,
 * direction, unit and population of the indicator are fixed and are not accepted here (the global ValidationPipe rejects them).
 */
export class CreateKpiRuleVersionDto {
    @ApiPropertyOptional({ type: 'integer', nullable: true, minimum: 1, description: 'Delivery zone (ID) the exception is for. Omitted or null: the global rule. An exception needs `exceptionJustification`' })
    @IsOptional()
    @IsInt({ message: 'deliveryZoneId must be an integer.' })
    @Min(1)
    @Max(INT4_MAX)
    deliveryZoneId?: number | null;

    @ApiProperty({ type: 'number', format: 'double', minimum: 0, maximum: MAX_VALUE, description: 'On target: at least (higher is better) or at most (lower is better) this value, in the unit of the indicator. At most two decimals. A percentage goes up to 100' })
    @IsNumber({ allowNaN: false, allowInfinity: false, maxDecimalPlaces: 2 }, { message: 'targetValue must be a number with at most two decimals.' })
    @Min(0)
    @Max(MAX_VALUE)
    targetValue!: number;

    @ApiProperty({ type: 'number', format: 'double', minimum: 0, maximum: MAX_VALUE, description: 'Critical limit, on the worse side of the target (or equal to it: no warning band). At most two decimals' })
    @IsNumber({ allowNaN: false, allowInfinity: false, maxDecimalPlaces: 2 }, { message: 'criticalValue must be a number with at most two decimals.' })
    @Min(0)
    @Max(MAX_VALUE)
    criticalValue!: number;

    @ApiProperty({ type: 'integer', minimum: 1, description: 'Smallest sample that is judged against the target; below it the status is «Sin datos»' })
    @IsInt({ message: 'minSample must be an integer.' })
    @Min(1)
    @Max(INT4_MAX)
    minSample!: number;

    @ApiProperty({ type: 'integer', minimum: 1, maximum: MAX_WINDOW_DAYS, description: 'Days the indicator is evaluated over' })
    @IsInt({ message: 'evaluationWindowDays must be an integer.' })
    @Min(1)
    @Max(MAX_WINDOW_DAYS)
    evaluationWindowDays!: number;

    @ApiPropertyOptional({ type: 'integer', nullable: true, minimum: 1, description: 'Optional extra alert: this many events within `alertWindowDays`. Both fields or neither. It counts events and is never shown as a value of the indicator' })
    @IsOptional()
    @IsInt({ message: 'alertCountThreshold must be an integer.' })
    @Min(1)
    @Max(INT4_MAX)
    alertCountThreshold?: number | null;

    @ApiPropertyOptional({ type: 'integer', nullable: true, minimum: 1, maximum: MAX_WINDOW_DAYS, description: 'Days of the extra alert window. Both fields or neither' })
    @IsOptional()
    @IsInt({ message: 'alertWindowDays must be an integer.' })
    @Min(1)
    @Max(MAX_WINDOW_DAYS)
    alertWindowDays?: number | null;

    @ApiProperty({ type: String, minLength: 1, maxLength: 500, description: 'Why this version is set (recorded in the history, with the author and the date)' })
    @Transform(trim)
    @IsString()
    @MinLength(1, { message: 'changeReason must not be empty.' })
    @MaxLength(500)
    changeReason!: string;

    @ApiPropertyOptional({ type: String, nullable: true, maxLength: 500, description: 'Why the zone needs its own rule. Required for an exception, not allowed on the global rule' })
    @IsOptional()
    @Transform(trim)
    @IsString()
    @MaxLength(500)
    exceptionJustification?: string | null;

    @ApiProperty({ type: String, format: 'date', description: 'First Bolivia day (YYYY-MM-DD) the version is in force. Today or later: a rule never starts in the past and never repaints it. It closes the open version of the same indicator and scope on that day' })
    @IsDateString({ strict: true }, { message: DATE_MESSAGE('validFrom') })
    @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: DATE_MESSAGE('validFrom') })
    validFrom!: string;
}

/** Retires the open rule of an indicator and scope without replacing it: from then on the indicator is only informative there. */
export class RetireKpiRuleDto {
    @ApiPropertyOptional({ type: 'integer', nullable: true, minimum: 1, description: 'Zone (ID) of the exception to retire. Omitted or null: the global rule' })
    @IsOptional()
    @IsInt({ message: 'deliveryZoneId must be an integer.' })
    @Min(1)
    @Max(INT4_MAX)
    deliveryZoneId?: number | null;

    @ApiProperty({ type: String, format: 'date', description: 'First Bolivia day (YYYY-MM-DD) the rule is no longer in force. Today or later, and not before the day the rule starts' })
    @IsDateString({ strict: true }, { message: DATE_MESSAGE('validTo') })
    @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: DATE_MESSAGE('validTo') })
    validTo!: string;

    @ApiProperty({ type: String, minLength: 1, maxLength: 500, description: 'Why the rule is retired' })
    @Transform(trim)
    @IsString()
    @MinLength(1, { message: 'reason must not be empty.' })
    @MaxLength(500)
    reason!: string;
}

export class GrantKpiRuleEditorDto {
    @ApiProperty({ type: String, maxLength: 40, example: 'delivery_promise_compliance', description: 'Code of the indicator whose rules the user will be able to edit (its global rule and its zone exceptions)' })
    @Transform(trim)
    @IsString()
    @MinLength(1)
    @MaxLength(40)
    kpiCode!: string;

    @ApiProperty({ type: 'integer', minimum: 1, description: 'User (ID) to grant the permission to. Only an active coordinator or supervisor: the administrator and root edit every indicator without a permission' })
    @IsInt({ message: 'userId must be an integer.' })
    @Min(1)
    @Max(INT4_MAX)
    userId!: number;

    @ApiProperty({ type: String, minLength: 1, maxLength: 500, description: 'Why the permission is granted' })
    @Transform(trim)
    @IsString()
    @MinLength(1, { message: 'reason must not be empty.' })
    @MaxLength(500)
    reason!: string;
}

export class RevokeKpiRuleEditorDto {
    @ApiProperty({ type: String, minLength: 1, maxLength: 500, description: 'Why the permission is revoked. The permission is kept in the history, never deleted' })
    @Transform(trim)
    @IsString()
    @MinLength(1, { message: 'reason must not be empty.' })
    @MaxLength(500)
    reason!: string;
}

export class FindKpiRuleEditorsParamsDto {
    @ApiPropertyOptional({ type: String, maxLength: 40, description: 'Only the permissions of this indicator (code)' })
    @IsOptional()
    @Transform(trim)
    @IsString()
    @MaxLength(40)
    kpiCode?: string;

    @ApiPropertyOptional({ type: 'integer', minimum: 1, description: 'Only the permissions of this user (ID)' })
    @IsOptional()
    @Type(() => Number)
    @IsInt({ message: "The 'userId' parameter must be an integer." })
    @Min(1)
    @Max(INT4_MAX)
    userId?: number;

    @ApiPropertyOptional({ type: Boolean, default: false, description: '`true` also lists the revoked permissions (the history of who could edit). Omitted: only the ones in force' })
    @IsOptional()
    @Transform(({ value }) => transformToBoolean(value, 'includeRevoked') ?? undefined)
    @IsBoolean()
    includeRevoked?: boolean;
}
