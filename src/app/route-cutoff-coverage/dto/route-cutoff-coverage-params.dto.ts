import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsDateString, IsIn, IsInt, IsOptional, Matches, Max, Min } from 'class-validator';
import { INT4_MAX } from '../../../shared/constants/int4.js';

export const COVERAGE_SHIFTS = ['morning', 'afternoon'] as const;
export const COVERAGE_CASE_STATUSES = ['unrouted', 'covered', 'excluded'] as const;
export type CoverageShift = (typeof COVERAGE_SHIFTS)[number];
export type CoverageCaseStatus = (typeof COVERAGE_CASE_STATUSES)[number];

const MAX_PAGE = 1_000_000;
const MAX_LIMIT = 100;
const dateMessage = (name: string) => `The '${name}' parameter must be a valid date in YYYY-MM-DD format.`;

export class CoverageFiltersParamsDto {
    @ApiProperty({ type: String, format: 'date', description: 'First route day of the range, in YYYY-MM-DD, inclusive' })
    @IsDateString({ strict: true }, { message: dateMessage('from') })
    @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: dateMessage('from') })
    from!: string;

    @ApiProperty({ type: String, format: 'date', description: 'Last route day of the range, in YYYY-MM-DD, inclusive. Not before `from`, at most 366 days' })
    @IsDateString({ strict: true }, { message: dateMessage('to') })
    @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: dateMessage('to') })
    to!: string;

    @ApiPropertyOptional({ type: 'integer', minimum: 1, description: 'Only this delivery zone (ID), as the dispatch had it at the cutoff' })
    @IsOptional()
    @Type(() => Number)
    @IsInt({ message: "The 'zoneId' parameter must be an integer." })
    @Min(1, { message: "The 'zoneId' parameter must be >= 1." })
    @Max(INT4_MAX, { message: `The 'zoneId' parameter must be <= ${INT4_MAX}.` })
    zoneId?: number;

    @ApiPropertyOptional({ enum: COVERAGE_SHIFTS, description: '`morning` (window starting before 12:00 in Bolivia) or `afternoon`. A dispatch with no window is in neither' })
    @IsOptional()
    @IsIn(COVERAGE_SHIFTS, { message: "The 'shift' parameter must be one of: morning, afternoon." })
    shift?: CoverageShift;
}

export class CoverageCasesParamsDto extends CoverageFiltersParamsDto {
    @ApiPropertyOptional({ enum: COVERAGE_CASE_STATUSES, default: 'unrouted', description: '`unrouted` (eligible with no confirmed route: the queue), `covered` or `excluded`' })
    @IsOptional()
    @IsIn(COVERAGE_CASE_STATUSES, { message: `The 'status' parameter must be one of: ${COVERAGE_CASE_STATUSES.join(', ')}.` })
    status: CoverageCaseStatus = 'unrouted';

    @ApiPropertyOptional({ type: 'integer', example: 1, minimum: 1, maximum: MAX_PAGE, default: 1, description: 'Page number (starts at 1)' })
    @IsOptional()
    @Type(() => Number)
    @IsInt({ message: "The 'page' parameter must be an integer." })
    @Min(1, { message: "The 'page' parameter must be >= 1." })
    @Max(MAX_PAGE, { message: `The 'page' parameter must be <= ${MAX_PAGE}.` })
    page: number = 1;

    @ApiPropertyOptional({ type: 'integer', example: 10, minimum: 1, maximum: MAX_LIMIT, default: 10, description: `Items per page. Default 10, maximum ${MAX_LIMIT}` })
    @IsOptional()
    @Type(() => Number)
    @IsInt({ message: "The 'limit' parameter must be an integer." })
    @Min(1, { message: "The 'limit' parameter must be >= 1." })
    @Max(MAX_LIMIT, { message: `The 'limit' parameter must be <= ${MAX_LIMIT}.` })
    limit: number = 10;
}
