import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsDateString, IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { INT4_MAX } from '../../../shared/constants/int4.js';
import { DispatchStatusEnum } from '../../../shared/enums/dispatch-status.enum.js';
import { PickupAppointmentCategory } from '../domain/appointment-cohort.js';

const DATE_MESSAGE = (name: string) => `The '${name}' parameter must be a valid date in YYYY-MM-DD format.`;
const STATUSES = Object.values(DispatchStatusEnum);
const CATEGORIES = Object.values(PickupAppointmentCategory);

export const APPOINTMENT_DETAIL_MAX_LIMIT = 100;
export const APPOINTMENT_DETAIL_MAX_PAGE = 1_000_000;

const lower = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.toLowerCase() : value);

/** Filters and paging of `GET /reports/pickup-appointments` (ST-387.2). */
export class PickupAppointmentKpiParamsDto {
    // No `example` on the query parameters: Swagger UI would send it on "Try it out" (guarded by test/swagger.e2e-spec.ts).
    @ApiProperty({ type: String, format: 'date', description: 'First day of the range, in YYYY-MM-DD (e.g. 2026-11-01), inclusive. Bolivia days (America/La_Paz), matched against the end of the measured appointment window' })
    @IsDateString({ strict: true }, { message: DATE_MESSAGE('from') })
    @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: DATE_MESSAGE('from') })
    from!: string;

    @ApiProperty({ type: String, format: 'date', description: 'Last day of the range, in YYYY-MM-DD (e.g. 2026-11-30), inclusive (the whole day counts). Must not be before `from`, and the range must not exceed 366 days' })
    @IsDateString({ strict: true }, { message: DATE_MESSAGE('to') })
    @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: DATE_MESSAGE('to') })
    to!: string;

    @ApiPropertyOptional({ type: String, maxLength: 100, description: 'Only pickups of this supplier (the `supplierId` Compras sent); empty means no filter. It narrows the cohort, so the figure is no longer judged against the rule' })
    @IsOptional()
    @Transform(({ value }) => (typeof value === 'string' && value.trim() === '' ? undefined : value))
    @IsString({ message: "The 'supplierId' parameter must be a string." })
    @MaxLength(100, { message: "The 'supplierId' parameter must be at most 100 characters." })
    supplierId?: string;

    @ApiPropertyOptional({ type: 'integer', minimum: 1, description: 'Only pickups whose destination is this warehouse (ID). It narrows the cohort, so the figure is no longer judged against the rule' })
    @IsOptional()
    @Type(() => Number)
    @IsInt({ message: "The 'warehouseId' parameter must be an integer." })
    @Min(1, { message: "The 'warehouseId' parameter must be >= 1." })
    @Max(INT4_MAX, { message: `The 'warehouseId' parameter must be <= ${INT4_MAX}.` })
    warehouseId?: number;

    @ApiPropertyOptional({ type: 'integer', minimum: 1, description: 'Only pickups of this delivery zone (ID). Supplier pickups usually carry no zone, so this filter may leave nothing. It narrows the cohort, so the figure is no longer judged against the rule' })
    @IsOptional()
    @Type(() => Number)
    @IsInt({ message: "The 'zoneId' parameter must be an integer." })
    @Min(1, { message: "The 'zoneId' parameter must be >= 1." })
    @Max(INT4_MAX, { message: `The 'zoneId' parameter must be <= ${INT4_MAX}.` })
    zoneId?: number;

    @ApiPropertyOptional({ enum: STATUSES, description: 'Only pickups in this current status. It narrows the cohort, so the figure is no longer judged against the rule' })
    @IsOptional()
    @Transform(lower)
    @IsIn(STATUSES, { message: `The 'status' parameter must be one of: ${STATUSES.join(', ')}.` })
    status?: DispatchStatusEnum;

    @ApiPropertyOptional({ enum: CATEGORIES, description: 'Only the appointments of this category in the detail list. It never changes the rate or the counts' })
    @IsOptional()
    @IsIn(CATEGORIES, { message: `The 'category' parameter must be one of: ${CATEGORIES.join(', ')}.` })
    category?: PickupAppointmentCategory;

    @ApiPropertyOptional({ type: 'integer', minimum: 1, maximum: APPOINTMENT_DETAIL_MAX_PAGE, default: 1, example: 1, description: 'Page of the detail list (starts at 1). Default: 1' })
    @IsOptional()
    @Type(() => Number)
    @IsInt({ message: "The 'page' parameter must be an integer." })
    @Min(1, { message: "The 'page' parameter must be >= 1." })
    @Max(APPOINTMENT_DETAIL_MAX_PAGE, { message: `The 'page' parameter must be <= ${APPOINTMENT_DETAIL_MAX_PAGE}.` })
    page: number = 1;

    @ApiPropertyOptional({ type: 'integer', minimum: 1, maximum: APPOINTMENT_DETAIL_MAX_LIMIT, default: 10, example: 10, description: `Appointments per page of the detail list. Default: 10, maximum: ${APPOINTMENT_DETAIL_MAX_LIMIT}` })
    @IsOptional()
    @Type(() => Number)
    @IsInt({ message: "The 'limit' parameter must be an integer." })
    @Min(1, { message: "The 'limit' parameter must be >= 1." })
    @Max(APPOINTMENT_DETAIL_MAX_LIMIT, { message: `The 'limit' parameter must be <= ${APPOINTMENT_DETAIL_MAX_LIMIT}.` })
    limit: number = 10;
}
