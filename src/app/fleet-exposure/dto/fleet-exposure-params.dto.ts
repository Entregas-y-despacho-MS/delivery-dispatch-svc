import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsDateString, IsEnum, IsIn, IsInt, IsNotEmpty, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { INT4_MAX } from '../../../shared/constants/int4.js';
import { DelayCause, ReportGranularity, ReportShift } from '../domain/fleet-exposure.js';

const DATE_MESSAGE = (name: string) => `The '${name}' parameter must be a valid date in YYYY-MM-DD format.`;
const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const MAX_PAGE = 1_000_000;
const MAX_LIMIT = 100;

export class ExposureRangeParamsDto {
    @ApiProperty({ type: String, format: 'date', description: 'First day of the range, in YYYY-MM-DD, inclusive (Bolivia days)' })
    @IsDateString({ strict: true }, { message: DATE_MESSAGE('from') })
    @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: DATE_MESSAGE('from') })
    from!: string;

    @ApiProperty({ type: String, format: 'date', description: 'Last day of the range, in YYYY-MM-DD, inclusive. Not before `from`, at most 366 days' })
    @IsDateString({ strict: true }, { message: DATE_MESSAGE('to') })
    @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: DATE_MESSAGE('to') })
    to!: string;
}

export class ExposurePageParamsDto extends ExposureRangeParamsDto {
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

export class ExposureFiltersParamsDto extends ExposurePageParamsDto {
    @ApiPropertyOptional({ type: 'integer', minimum: 1, description: 'Only this delivery zone (ID)' })
    @IsOptional()
    @Type(() => Number)
    @IsInt({ message: "The 'zoneId' parameter must be an integer." })
    @Min(1, { message: "The 'zoneId' parameter must be >= 1." })
    @Max(INT4_MAX, { message: `The 'zoneId' parameter must be <= ${INT4_MAX}.` })
    zoneId?: number;

    @ApiPropertyOptional({ type: String, maxLength: 50, description: 'Only vehicles of this type, as the vehicle has it' })
    @IsOptional()
    @Transform(trim)
    @IsString()
    @IsNotEmpty({ message: "The 'vehicleType' parameter must not be empty." })
    @MaxLength(50, { message: "The 'vehicleType' parameter must not exceed 50 characters." })
    vehicleType?: string;

    @ApiPropertyOptional({ enum: ReportShift, description: '`morning` (before 12:00 in Bolivia) or `afternoon`' })
    @IsOptional()
    @IsIn(Object.values(ReportShift), { message: "The 'shift' parameter must be one of: morning, afternoon." })
    shift?: ReportShift;

    @ApiPropertyOptional({ enum: ReportGranularity, default: ReportGranularity.WEEK, description: 'Size of the periods of the trend: `week` (default, named by its Monday) or `day`' })
    @IsOptional()
    @IsIn(Object.values(ReportGranularity), { message: "The 'granularity' parameter must be one of: day, week." })
    granularity?: ReportGranularity;
}

export class DelayCasesParamsDto extends ExposureFiltersParamsDto {
    @ApiPropertyOptional({ type: 'integer', minimum: 1, description: 'Only the cases of this driver (user ID)' })
    @IsOptional()
    @Type(() => Number)
    @IsInt({ message: "The 'driverId' parameter must be an integer." })
    @Min(1, { message: "The 'driverId' parameter must be >= 1." })
    @Max(INT4_MAX, { message: `The 'driverId' parameter must be <= ${INT4_MAX}.` })
    driverId?: number;

    @ApiPropertyOptional({ enum: DelayCause, description: 'Only the late cases with this cause. `unattributed`: nobody confirmed one' })
    @IsOptional()
    @IsEnum(DelayCause, { message: `The 'cause' parameter must be one of: ${Object.values(DelayCause).join(', ')}.` })
    cause?: DelayCause;
}

export class ConfirmDelayCauseDto {
    @ApiProperty({ enum: DelayCause, example: DelayCause.IMPOSSIBLE_ROUTE, description: 'Only `driver_controllable` counts against the driver. `unattributed` takes a previous confirmation back' })
    @IsEnum(DelayCause, { message: `cause must be one of: ${Object.values(DelayCause).join(', ')}.` })
    cause!: DelayCause;

    @ApiProperty({ maxLength: 500, example: 'El puente de la ruta estaba cerrado', description: 'Why that cause. Trimmed' })
    @Transform(trim)
    @IsString()
    @IsNotEmpty({ message: 'reason is required.' })
    @MaxLength(500, { message: 'reason must not exceed 500 characters.' })
    reason!: string;
}

export class VoidVehicleFailureDto {
    @ApiProperty({ maxLength: 500, example: 'Registrada dos veces', description: 'Why the failure is discarded. Trimmed' })
    @Transform(trim)
    @IsString()
    @IsNotEmpty({ message: 'reason is required.' })
    @MaxLength(500, { message: 'reason must not exceed 500 characters.' })
    reason!: string;
}
