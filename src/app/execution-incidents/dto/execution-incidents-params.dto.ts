import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsDateString, IsIn, IsInt, IsOptional, Matches, Max, Min } from 'class-validator';
import { INT4_MAX } from '../../../shared/constants/int4.js';
import { PaginationParamsDto } from '../../../shared/dto/index.js';
import { transformToBoolean } from '../../../shared/utils/transformers.util.js';
import { OPERATING_TIME_ZONE } from '../../../modules/dispatch/dispatches/utils/operating-date.util.js';
import { CAUSAL_CLASSES, SEVERITIES, type CausalClass, type Severity } from '../domain/execution-incident-rate.js';

const DATE_MESSAGE = (name: string) => `The '${name}' parameter must be a valid date in YYYY-MM-DD format.`;
const ORDERS = ['asc', 'desc'] as const;

const lower = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.toLowerCase() : value);

/**
 * Query of the report of deliveries executed with an incident (ST-385.2, ES-385). Every filter combines with AND. `page`/`limit` paginate the
 * event detail only; the rate and the breakdowns always cover the whole filtered cohort. The cause, severity and attempt filters narrow the
 * incidents (the numerator); the denominator stays every delivery that started its execution in the range.
 */
export class ExecutionIncidentsParamsDto extends PaginationParamsDto {
    // No `example` on the query parameters of this class: Swagger UI would send it on "Try it out" (guarded by test/swagger.e2e-spec.ts).
    @ApiProperty({ type: String, format: 'date', description: 'First day of the range, in YYYY-MM-DD (e.g. 2026-11-01), inclusive. Bolivia days (America/La_Paz). The cohort is placed by the first time each delivery went in transit' })
    @IsDateString({ strict: true }, { message: DATE_MESSAGE('from') })
    @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: DATE_MESSAGE('from') })
    from!: string;

    @ApiProperty({ type: String, format: 'date', description: 'Last day of the range, in YYYY-MM-DD (e.g. 2026-11-30), inclusive (the whole day counts). Must not be before `from`, and the range must not exceed 366 days' })
    @IsDateString({ strict: true }, { message: DATE_MESSAGE('to') })
    @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: DATE_MESSAGE('to') })
    to!: string;

    @ApiPropertyOptional({ type: String, enum: [OPERATING_TIME_ZONE], description: `Time zone the days are read and shown in. Only \`${OPERATING_TIME_ZONE}\` is accepted (the default): the calculation is always done on UTC timestamps` })
    @IsOptional()
    @IsIn([OPERATING_TIME_ZONE], { message: `The 'timeZone' parameter must be ${OPERATING_TIME_ZONE}.` })
    timeZone?: string;

    @ApiPropertyOptional({ type: 'integer', minimum: 1, description: 'Only deliveries of this delivery zone (ID). It is the CURRENT zone of the delivery, not the one it had when it started' })
    @IsOptional()
    @Type(() => Number)
    @IsInt({ message: "The 'zoneId' parameter must be an integer." })
    @Min(1, { message: "The 'zoneId' parameter must be >= 1." })
    @Max(INT4_MAX, { message: `The 'zoneId' parameter must be <= ${INT4_MAX}.` })
    zoneId?: number;

    @ApiPropertyOptional({ enum: CAUSAL_CLASSES, description: 'Only the incidents with this cause. `other` is a cause not confirmed; `vehicle` only when a valid mechanical breakdown is linked to the incident' })
    @IsOptional()
    @Transform(lower)
    @IsIn(CAUSAL_CLASSES, { message: `The 'causalClass' parameter must be one of: ${CAUSAL_CLASSES.join(', ')}.` })
    causalClass?: CausalClass;

    @ApiPropertyOptional({ enum: SEVERITIES, description: 'Only the incidents with this severity, as the reason had it when the incident happened' })
    @IsOptional()
    @Transform(lower)
    @IsIn(SEVERITIES, { message: `The 'severity' parameter must be one of: ${SEVERITIES.join(', ')}.` })
    severity?: Severity;

    @ApiPropertyOptional({ type: Boolean, description: '`true`: only the incidents whose reason also consumed a delivery attempt (a failed attempt); `false`: only the ones that did not. Omitted: all' })
    @IsOptional()
    @Transform(({ value }) => transformToBoolean(value, 'countsAsAttempt') ?? undefined)
    countsAsAttempt?: boolean;

    @ApiPropertyOptional({ enum: ORDERS, default: 'desc', description: 'Order of the event detail by the instant of the incident. Stable: the incident id breaks ties' })
    @IsOptional()
    @Transform(lower)
    @IsIn(ORDERS, { message: "The 'order' parameter must be one of: asc, desc." })
    order?: (typeof ORDERS)[number];
}
