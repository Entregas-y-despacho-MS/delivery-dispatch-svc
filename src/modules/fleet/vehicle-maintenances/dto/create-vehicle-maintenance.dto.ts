import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsDateString, IsIn, IsInt, IsNotEmpty, IsOptional, IsPositive, IsString, IsUUID, Matches, Max, MaxLength } from 'class-validator';
import { INT4_MAX } from '../../../../shared/constants/int4.js';
import { VehicleFailureClassification } from '../../vehicle-exposure/vehicle-failure.enum.js';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class CreateVehicleMaintenanceDto {
    @ApiProperty({ type: 'integer', example: 7, description: 'Vehicle the incident happened to' })
    @IsInt()
    @IsPositive()
    @Max(INT4_MAX)
    vehicleId: number;

    // Required here (unlike the column itself, which allows NULL for a routine maintenance with no
    // incident) — this endpoint is specifically for registering an incident (RF-A34, Escenario 1/2),
    // not RF-A17's broader "schedule routine maintenance" case.
    @ApiProperty({ type: 'integer', example: 3, description: 'Vehicle incident type that happened. Required — this endpoint is for registering an incident, not a routine maintenance' })
    @IsInt()
    @IsPositive()
    @Max(INT4_MAX)
    vehicleIncidentTypeId: number;

    @ApiProperty({ example: 'Se sintió ruido metálico en las pastillas de freno delanteras', maxLength: 1000, description: 'Free-text detail of what happened. Trimmed' })
    @Transform(trim)
    @IsString()
    @IsNotEmpty({ message: 'Description is required.' })
    @MaxLength(1000, { message: 'Description must not exceed 1000 characters.' })
    description: string;

    @ApiPropertyOptional({ type: String, format: 'date-time', description: 'Real instant of the failure. Send it together with `failureClassification` to record the failure for the fleet indicator; without both, only the maintenance is saved. Never in the future' })
    @IsOptional()
    @IsDateString({ strict: true }, { message: 'failureOccurredAt must be an ISO 8601 date and time.' })
    @Matches(/T.*(Z|[+-]\d{2}:\d{2})$/, { message: 'failureOccurredAt must include the time and the time zone.' })
    failureOccurredAt?: string;

    @ApiPropertyOptional({ enum: VehicleFailureClassification, description: 'What happened: only `mechanical_breakdown` counts as a failure of the indicator. Goes with `failureOccurredAt`' })
    @IsOptional()
    @IsIn(Object.values(VehicleFailureClassification), { message: `failureClassification must be one of: ${Object.values(VehicleFailureClassification).join(', ')}.` })
    failureClassification?: VehicleFailureClassification;

    @ApiPropertyOptional({ type: String, format: 'uuid', description: 'Incident the driver reported for the same failure, on a route of this vehicle. Only with the two fields above' })
    @IsOptional()
    @IsUUID('7', { message: 'dispatchIncidentId must be a UUID v7.' })
    dispatchIncidentId?: string;
}
