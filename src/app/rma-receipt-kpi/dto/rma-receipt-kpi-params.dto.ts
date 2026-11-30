import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsDateString, IsIn, IsInt, IsOptional, Matches, Max, Min } from 'class-validator';
import { INT4_MAX } from '../../../shared/constants/int4.js';
import { DispatchStatusEnum } from '../../../shared/enums/dispatch-status.enum.js';
import { RmaCycleCategory } from '../domain/rma-cycle.js';

const DATE_MESSAGE = (name: string) => `The '${name}' parameter must be a valid date in YYYY-MM-DD format.`;
const STATUSES = Object.values(DispatchStatusEnum);
const CATEGORIES = Object.values(RmaCycleCategory);

export const RMA_DETAIL_MAX_LIMIT = 100;
export const RMA_DETAIL_MAX_PAGE = 1_000_000;

const lower = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.toLowerCase() : value);

/** Filters and paging of `GET /reports/rma-receipts` (ST-387.2). */
export class RmaReceiptKpiParamsDto {
    // No `example` on the query parameters: Swagger UI would send it on "Try it out" (guarded by test/swagger.e2e-spec.ts).
    @ApiProperty({ type: String, format: 'date', description: 'First day of the range, in YYYY-MM-DD (e.g. 2026-11-01), inclusive. Bolivia days (America/La_Paz). A received RMA is placed by its physical receipt; one not received yet, by its approval' })
    @IsDateString({ strict: true }, { message: DATE_MESSAGE('from') })
    @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: DATE_MESSAGE('from') })
    from!: string;

    @ApiProperty({ type: String, format: 'date', description: 'Last day of the range, in YYYY-MM-DD (e.g. 2026-11-30), inclusive (the whole day counts). Must not be before `from`, and the range must not exceed 366 days' })
    @IsDateString({ strict: true }, { message: DATE_MESSAGE('to') })
    @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: DATE_MESSAGE('to') })
    to!: string;

    @ApiPropertyOptional({ type: 'integer', minimum: 1, description: 'Only RMA whose return pickup goes to this warehouse (ID). Receipts that match no pickup are left out. It narrows the cohort, so the figure is no longer judged against the rule' })
    @IsOptional()
    @Type(() => Number)
    @IsInt({ message: "The 'warehouseId' parameter must be an integer." })
    @Min(1, { message: "The 'warehouseId' parameter must be >= 1." })
    @Max(INT4_MAX, { message: `The 'warehouseId' parameter must be <= ${INT4_MAX}.` })
    warehouseId?: number;

    @ApiPropertyOptional({ type: 'integer', minimum: 1, description: 'Only RMA whose return pickup is in this delivery zone (ID). Receipts that match no pickup are left out. It narrows the cohort, so the figure is no longer judged against the rule' })
    @IsOptional()
    @Type(() => Number)
    @IsInt({ message: "The 'zoneId' parameter must be an integer." })
    @Min(1, { message: "The 'zoneId' parameter must be >= 1." })
    @Max(INT4_MAX, { message: `The 'zoneId' parameter must be <= ${INT4_MAX}.` })
    zoneId?: number;

    @ApiPropertyOptional({ enum: STATUSES, description: 'Only RMA whose return pickup is in this current status. It narrows the cohort, so the figure is no longer judged against the rule' })
    @IsOptional()
    @Transform(lower)
    @IsIn(STATUSES, { message: `The 'status' parameter must be one of: ${STATUSES.join(', ')}.` })
    status?: DispatchStatusEnum;

    @ApiPropertyOptional({ enum: CATEGORIES, description: 'Only the RMA of this category in the detail list. It never changes the median or the summaries' })
    @IsOptional()
    @IsIn(CATEGORIES, { message: `The 'category' parameter must be one of: ${CATEGORIES.join(', ')}.` })
    category?: RmaCycleCategory;

    @ApiPropertyOptional({ type: 'integer', minimum: 1, maximum: RMA_DETAIL_MAX_PAGE, default: 1, example: 1, description: 'Page of the detail list (starts at 1). Default: 1' })
    @IsOptional()
    @Type(() => Number)
    @IsInt({ message: "The 'page' parameter must be an integer." })
    @Min(1, { message: "The 'page' parameter must be >= 1." })
    @Max(RMA_DETAIL_MAX_PAGE, { message: `The 'page' parameter must be <= ${RMA_DETAIL_MAX_PAGE}.` })
    page: number = 1;

    @ApiPropertyOptional({ type: 'integer', minimum: 1, maximum: RMA_DETAIL_MAX_LIMIT, default: 10, example: 10, description: `RMA per page of the detail list. Default: 10, maximum: ${RMA_DETAIL_MAX_LIMIT}` })
    @IsOptional()
    @Type(() => Number)
    @IsInt({ message: "The 'limit' parameter must be an integer." })
    @Min(1, { message: "The 'limit' parameter must be >= 1." })
    @Max(RMA_DETAIL_MAX_LIMIT, { message: `The 'limit' parameter must be <= ${RMA_DETAIL_MAX_LIMIT}.` })
    limit: number = 10;
}
