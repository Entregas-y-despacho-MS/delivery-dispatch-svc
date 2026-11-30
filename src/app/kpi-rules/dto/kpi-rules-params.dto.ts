import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsDateString, IsInt, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { INT4_MAX } from '../../../shared/constants/int4.js';

const DATE_MESSAGE = "The 'date' parameter must be a valid date in YYYY-MM-DD format.";
const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
/** `?value=` is no value, not a 0: an empty text must not become a number that gets judged. */
const numberOrUndefined = ({ value }: { value: unknown }) => (value === '' || value === undefined || value === null ? undefined : Number(value));

/** The zone and the day the rule in force is read for. Shared by the list, the history and the evaluation. */
export class KpiRuleScopeParamsDto {
    // No `example` on the query parameters (Swagger UI would send it on "Try it out"; guarded by test/swagger.e2e-spec.ts).
    @ApiPropertyOptional({ type: 'integer', minimum: 1, description: 'Delivery zone (ID). Its exception rule applies when it has one in force, else the global rule. Omitted: the global rule' })
    @IsOptional()
    @Type(() => Number)
    @IsInt({ message: "The 'zoneId' parameter must be an integer." })
    @Min(1, { message: "The 'zoneId' parameter must be >= 1." })
    @Max(INT4_MAX, { message: `The 'zoneId' parameter must be <= ${INT4_MAX}.` })
    zoneId?: number;

    @ApiPropertyOptional({ type: String, format: 'date', description: 'Bolivia day (YYYY-MM-DD) the rule in force is read for. For a past period it is its last day, so a later rule never repaints it. Omitted: today in America/La_Paz' })
    @IsOptional()
    @IsDateString({ strict: true }, { message: DATE_MESSAGE })
    @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: DATE_MESSAGE })
    date?: string;
}

/** History of one indicator: every version, optionally narrowed to one zone. */
export class KpiRuleHistoryParamsDto {
    @ApiPropertyOptional({ type: 'integer', minimum: 1, description: 'Only the versions of the exception of this delivery zone (ID). Omitted: the global rule and every exception' })
    @IsOptional()
    @Type(() => Number)
    @IsInt({ message: "The 'zoneId' parameter must be an integer." })
    @Min(1, { message: "The 'zoneId' parameter must be >= 1." })
    @Max(INT4_MAX, { message: `The 'zoneId' parameter must be <= ${INT4_MAX}.` })
    zoneId?: number;
}

/** The figure to judge against the rule in force: the value of the indicator and the sample behind it. */
export class KpiRuleEvaluateParamsDto extends KpiRuleScopeParamsDto {
    @ApiPropertyOptional({ type: 'number', format: 'double', minimum: 0, maximum: 1_000_000, description: 'Value of the indicator in its unit. Omitted when the indicator has no value (N/D or nothing to measure): the status is then «Sin datos»' })
    @IsOptional()
    @Transform(numberOrUndefined)
    @IsNumber({ allowNaN: false, allowInfinity: false }, { message: "The 'value' parameter must be a number." })
    @Min(0, { message: "The 'value' parameter must be >= 0." })
    @Max(1_000_000, { message: "The 'value' parameter must be <= 1000000." })
    value?: number;

    @ApiPropertyOptional({ type: 'integer', minimum: 0, description: 'Sample size behind `value` (the `n` of the indicator). Below the minimum sample of the rule the value is not judged. Omitted: 0' })
    @IsOptional()
    @Transform(numberOrUndefined)
    @IsInt({ message: "The 'sample' parameter must be an integer." })
    @Min(0, { message: "The 'sample' parameter must be >= 0." })
    @Max(INT4_MAX, { message: `The 'sample' parameter must be <= ${INT4_MAX}.` })
    sample?: number;

    @ApiPropertyOptional({ type: String, maxLength: 80, description: 'Cause the indicator gave for not being able to tell its value (N/D), for example `attempt_coverage_incomplete`. When present the status is «Sin datos» and the cause is returned' })
    @IsOptional()
    @Transform(trim)
    @IsString()
    @MaxLength(80, { message: "The 'unavailableReason' parameter must not exceed 80 characters." })
    unavailableReason?: string;
}
