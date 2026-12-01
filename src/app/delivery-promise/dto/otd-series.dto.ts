import { ApiExtraModels, ApiProperty, getSchemaPath } from '@nestjs/swagger';
import { OtdDimension, OtdGranularity } from '../domain/otd-series.js';
import { AppliedFiltersDto, OtdNdDto } from './otd-report.dto.js';

/** The counts and the rate of one group of the cohort: a period of the trend or a row of the breakdown. */
@ApiExtraModels(OtdNdDto)
export class OtdGroupRateDto {
    @ApiProperty({ type: 'integer', minimum: 0, example: 35, description: 'Delivered inside the promised window. The numerator of the group' })
    onTime!: number;

    @ApiProperty({ type: 'integer', minimum: 0, example: 3, description: 'Delivered outside the promised window' })
    late!: number;

    @ApiProperty({ type: 'integer', minimum: 0, example: 2, description: 'Not finished with its promise expired. It stays in the denominator and counts as a miss' })
    openOverdue!: number;

    @ApiProperty({ type: 'integer', minimum: 0, example: 2, description: 'Finished without a delivery (failed, returned, or cancelled after the promise expired)' })
    closedUndelivered!: number;

    @ApiProperty({ type: 'integer', minimum: 0, example: 1, description: 'Cancelled on or before the end of their promise: out of the denominator, shown apart' })
    excludedCancellations!: number;

    @ApiProperty({ type: 'integer', minimum: 0, example: 42, description: 'Denominator: `onTime + late + openOverdue + closedUndelivered`. It is also the sample size of the group' })
    denominator!: number;

    @ApiProperty({ type: 'number', format: 'double', nullable: true, minimum: 0, maximum: 100, example: 83.3, description: 'onTime / denominator as a percentage with one decimal; 100 only when none is out of the window. null (N/D, see `nd`) when the group has nothing to measure or the range has deliveries with no promise history; never 0' })
    percentage!: number | null;

    @ApiProperty({ nullable: true, allOf: [{ $ref: getSchemaPath(OtdNdDto) }], description: 'Why `percentage` is N/D; null when it can be shown' })
    nd!: OtdNdDto | null;
}

export class OtdTrendPointDto extends OtdGroupRateDto {
    @ApiProperty({ type: String, format: 'date', example: '2026-11-09', description: 'First day of the period (a Bolivia day). For `granularity=week` it is the Monday of the week, which may be before `from`; only promises that expired inside the range are counted in it' })
    period!: string;
}

@ApiExtraModels(OtdNdDto)
export class OtdTrendDto {
    @ApiProperty({ type: String, format: 'date', example: '2026-11-01', description: 'First Bolivia day of the range, inclusive' })
    from!: string;

    @ApiProperty({ type: String, format: 'date', example: '2026-11-30', description: 'Last Bolivia day of the range, inclusive' })
    to!: string;

    @ApiProperty({ enum: OtdGranularity, description: 'Size of the periods' })
    granularity!: OtdGranularity;

    @ApiProperty({ type: String, example: 'otd-promise-v1', description: 'Version of the rule that produced the figures' })
    ruleVersion!: string;

    @ApiProperty({ type: String, example: 'promise_window_end', description: 'The date each delivery is placed by: the end of its measured promise' })
    dateBasis!: string;

    @ApiProperty({ type: String, example: 'America/La_Paz', description: 'Time zone of the days' })
    timeZone!: string;

    @ApiProperty({ type: String, format: 'date-time', description: 'The moment the query ran: a promise counts as expired when it ended before it. Periods after today are not listed' })
    asOf!: string;

    @ApiProperty({ type: AppliedFiltersDto, description: 'The filters this answer was computed with' })
    filters!: AppliedFiltersDto;

    @ApiProperty({ type: 'integer', minimum: 0, example: 0, description: 'Notified deliveries of the range with no promise history. Above 0 every point is N/D (`history_coverage_incomplete`)' })
    unmeasurableCount!: number;

    @ApiProperty({ nullable: true, allOf: [{ $ref: getSchemaPath(OtdNdDto) }], description: 'Why the rate of the whole range is N/D; null when it can be shown' })
    nd!: OtdNdDto | null;

    @ApiProperty({ type: OtdGroupRateDto, description: 'The whole range as one group: the same figures as `GET /reports/otd`' })
    total!: OtdGroupRateDto;

    @ApiProperty({ type: [OtdTrendPointDto], description: 'One point per period, in order, including the periods with nothing to measure (N/D, `no_valid_cohort`)' })
    points!: OtdTrendPointDto[];

    @ApiProperty({ type: Boolean, description: 'true when the filters leave nothing to measure, exclude or flag: the screen shows "Sin datos"' })
    empty!: boolean;
}

export class OtdBreakdownRowDto extends OtdGroupRateDto {
    @ApiProperty({ type: String, nullable: true, example: '3', description: 'What the row groups by: a Bolivia day (`date`), a zone or service-level ID (`zone`, `serviceLevel`), or `morning`/`afternoon` (`shift`). null for the deliveries with no zone or service level' })
    key!: string | null;

    @ApiProperty({ type: String, nullable: true, example: 'Zona Sur', description: 'Name to show: the zone or service-level name, the day, or the shift. null when there is no zone or service level ("sin zona")' })
    label!: string | null;
}

@ApiExtraModels(OtdNdDto)
export class OtdBreakdownReportDto {
    @ApiProperty({ type: String, format: 'date', example: '2026-11-01', description: 'First Bolivia day of the range, inclusive' })
    from!: string;

    @ApiProperty({ type: String, format: 'date', example: '2026-11-30', description: 'Last Bolivia day of the range, inclusive' })
    to!: string;

    @ApiProperty({ enum: OtdDimension, description: 'What the cohort is split by' })
    by!: OtdDimension;

    @ApiProperty({ type: String, example: 'otd-promise-v1', description: 'Version of the rule that produced the figures' })
    ruleVersion!: string;

    @ApiProperty({ type: String, example: 'promise_window_end', description: 'The date each delivery is placed by: the end of its measured promise' })
    dateBasis!: string;

    @ApiProperty({ type: String, example: 'America/La_Paz', description: 'Time zone of the days' })
    timeZone!: string;

    @ApiProperty({ type: String, format: 'date-time', description: 'The moment the query ran' })
    asOf!: string;

    @ApiProperty({ type: AppliedFiltersDto, description: 'The filters this answer was computed with' })
    filters!: AppliedFiltersDto;

    @ApiProperty({ type: 'integer', minimum: 0, example: 0, description: 'Notified deliveries of the range with no promise history. Above 0 every row is N/D (`history_coverage_incomplete`)' })
    unmeasurableCount!: number;

    @ApiProperty({ nullable: true, allOf: [{ $ref: getSchemaPath(OtdNdDto) }], description: 'Why the rate of the whole range is N/D; null when it can be shown' })
    nd!: OtdNdDto | null;

    @ApiProperty({ type: OtdGroupRateDto, description: 'The whole range as one group: the same figures as `GET /reports/otd`. The rows add up to it' })
    total!: OtdGroupRateDto;

    @ApiProperty({ type: [OtdBreakdownRowDto], description: 'One row per group with something to measure or exclude. By date they are in order; by shift, morning first; by zone and service level, by name, with the ones with none last' })
    rows!: OtdBreakdownRowDto[];

    @ApiProperty({ type: Boolean, description: 'true when the filters leave nothing to measure, exclude or flag: the screen shows "Sin datos"' })
    empty!: boolean;
}
