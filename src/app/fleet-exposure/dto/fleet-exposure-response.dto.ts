import { ApiProperty } from '@nestjs/swagger';
import { PaginationResponseDto } from '../../../shared/dto/index.js';
import { DelayCause } from '../domain/fleet-exposure.js';
import { KpiEvaluationDto } from '../../kpi-rules/dto/kpi-rules-response.dto.js';

/** What the range registered and the rate leaves out. Only the dates and the vehicle type apply to it. */
export class FleetLeftOutDto {
    @ApiProperty({ type: 'integer', description: "Accidents of the range" })
    accidents!: number;

    @ApiProperty({ type: 'integer', description: "Routine maintenance of the range" })
    routineMaintenance!: number;

    @ApiProperty({ type: 'integer', description: "Failures that were voided" })
    voided!: number;

    @ApiProperty({ type: 'integer', description: "Mechanical breakdowns that did not happen during an operation" })
    outsideOperation!: number;
}

export class FleetTrendPointDto {
    @ApiProperty({ type: String, description: "Day, or Monday of the week (YYYY-MM-DD)" })
    period!: string;

    @ApiProperty({ type: 'integer', description: "Breakdowns of the period" })
    failures!: number;

    @ApiProperty({ type: 'integer', description: "Vehicle-days of the period" })
    vehicleDays!: number;

    @ApiProperty({ type: 'number', format: 'double', nullable: true, description: "Per 100 vehicle-days; null without exposure" })
    value!: number | null;
}

export class FleetFailureReportDto {
    @ApiProperty({ type: String, description: "Version of the calculation" })
    ruleVersion!: string;

    @ApiProperty({ type: String, description: "First day of the range" })
    from!: string;

    @ApiProperty({ type: String, description: "Last day of the range" })
    to!: string;

    @ApiProperty({ type: String, description: "`per_100_vehicle_days`" })
    unit!: string;

    @ApiProperty({ type: 'number', format: 'double', nullable: true, description: "Breakdowns per 100 vehicle-days; null when there is no exposure (N/D), never 0" })
    value!: number | null;

    @ApiProperty({ type: String, nullable: true, description: "Cause of the N/D: `no_operating_days`; null when there is a value" })
    nd!: string | null;

    @ApiProperty({ type: 'integer', description: "Numerator" })
    failures!: number;

    @ApiProperty({ type: 'integer', description: "Denominator" })
    vehicleDays!: number;

    @ApiProperty({ type: 'integer', description: "Vehicles that operated" })
    vehicles!: number;

    @ApiProperty({ type: 'integer', description: "Vehicle-days rebuilt from older routes" })
    reconstructedDays!: number;

    @ApiProperty({ type: () => FleetLeftOutDto, description: "Registered and not counted" })
    leftOut!: FleetLeftOutDto;

    @ApiProperty({ type: () => KpiEvaluationDto, description: "Status given by the KPI rule of the last day of the range" })
    evaluation!: KpiEvaluationDto;

    @ApiProperty({ type: () => [FleetTrendPointDto], description: "The same figures by period" })
    trend!: FleetTrendPointDto[];
}

export class FleetVehicleDto {
    @ApiProperty({ type: 'integer', description: "Vehicle" })
    vehicleId!: number;

    @ApiProperty({ type: String, description: "Plate" })
    plate!: string;

    @ApiProperty({ type: String, description: "Type of the vehicle" })
    vehicleType!: string;

    @ApiProperty({ type: 'integer', description: "Days it operated in the range" })
    vehicleDays!: number;

    @ApiProperty({ type: 'integer', description: "Breakdowns counted" })
    failures!: number;

    @ApiProperty({ type: 'integer', description: "Of minor severity" })
    minor!: number;

    @ApiProperty({ type: 'integer', description: "Of moderate severity" })
    moderate!: number;

    @ApiProperty({ type: 'integer', description: "Of critical severity" })
    critical!: number;

    @ApiProperty({ type: String, format: 'date-time', nullable: true, description: "Last breakdown counted in the range" })
    lastFailureAt!: Date | null;

    @ApiProperty({ type: 'integer', nullable: true, description: "Last maintenance of the vehicle" })
    lastMaintenanceId!: number | null;

    @ApiProperty({ type: String, nullable: true, description: "Its status" })
    lastMaintenanceStatus!: string | null;

    @ApiProperty({ type: String, format: 'date-time', nullable: true, description: "When it was registered" })
    lastMaintenanceAt!: Date | null;

    @ApiProperty({ type: Boolean, description: "An inspection alert of this plate is open" })
    openInspectionAlert!: boolean;

    @ApiProperty({ type: 'number', format: 'double', nullable: true, description: "Per 100 vehicle-days of this vehicle" })
    value!: number | null;

    @ApiProperty({ type: () => KpiEvaluationDto, description: "Status given by the KPI rule to this plate, with its vehicle-days as the sample; under the minimum sample it is not judged" })
    evaluation!: KpiEvaluationDto;
}

export class FleetVehiclesDto extends PaginationResponseDto<FleetVehicleDto> {
    @ApiProperty({ type: () => [FleetVehicleDto], description: 'Vehicles of the page, by plate' })
    declare data: FleetVehicleDto[];
}

export class FleetFailureEventDto {
    @ApiProperty({ type: 'integer', description: "Failure, the id used to void it" })
    failureId!: number;

    @ApiProperty({ type: String, format: 'date-time', description: "Real instant of the failure" })
    occurredAt!: Date;

    @ApiProperty({ type: String, format: 'date-time', description: "When it was registered" })
    reportedAt!: Date;

    @ApiProperty({ type: String, description: "`mechanical_breakdown`, `accident` or `routine_maintenance`" })
    classification!: string;

    @ApiProperty({ type: String, description: "Incident type at that moment" })
    incidentTypeCode!: string;

    @ApiProperty({ type: String, description: "`minor`, `moderate` or `critical`, at that moment" })
    severity!: string;

    @ApiProperty({ type: String, description: "Plate at that moment" })
    plate!: string;

    @ApiProperty({ type: 'integer', nullable: true, description: "Route it was running; null outside an operation" })
    routeBatchId!: number | null;

    @ApiProperty({ type: 'integer', nullable: true, description: "Driver of that route" })
    driverId!: number | null;

    @ApiProperty({ type: 'integer', nullable: true, description: "Its maintenance" })
    vehicleMaintenanceId!: number | null;

    @ApiProperty({ type: String, nullable: true, description: "Status of the maintenance" })
    maintenanceStatus!: string | null;

    @ApiProperty({ type: String, nullable: true, description: "Linked incident of the driver" })
    dispatchIncidentId!: string | null;

    @ApiProperty({ type: String, format: 'date-time', nullable: true, description: "When it was voided" })
    voidedAt!: Date | null;

    @ApiProperty({ type: String, nullable: true, description: "Why it was voided" })
    voidReason!: string | null;

    @ApiProperty({ type: Boolean, description: "Whether it can be in the numerator" })
    countsAsFailure!: boolean;
}

export class FleetFailureEventsDto extends PaginationResponseDto<FleetFailureEventDto> {
    @ApiProperty({ type: () => [FleetFailureEventDto], description: 'Failures of the page, the newest first' })
    declare data: FleetFailureEventDto[];
}

export class VehicleFailureVoidedDto {
    @ApiProperty({ type: 'integer', description: "Voided failure" })
    id!: number;

    @ApiProperty({ type: Boolean, description: "Always true" })
    voided!: boolean;
}

export class DelayFiguresDto {
    @ApiProperty({ type: 'number', format: 'double', nullable: true, description: "Late deliveries confirmed under the driver’s control per 100 opportunities; null without opportunities (N/D)" })
    value!: number | null;

    @ApiProperty({ type: String, nullable: true, description: "Cause of the N/D: `no_opportunities`; null when there is a value" })
    nd!: string | null;

    @ApiProperty({ type: 'integer', description: "Expired deliveries a driver could execute (denominator and sample)" })
    opportunities!: number;

    @ApiProperty({ type: 'integer', description: "Of them, not delivered by the end of the promise" })
    late!: number;

    @ApiProperty({ type: 'integer', description: "Late ones confirmed under the driver’s control (numerator)" })
    attributable!: number;

    @ApiProperty({ type: 'integer', description: "Late ones nobody confirmed a cause for" })
    unattributed!: number;

    @ApiProperty({ type: () => KpiEvaluationDto, description: "Status given by the KPI rule; under its minimum sample it is not judged" })
    evaluation!: KpiEvaluationDto;
}

/** Late deliveries by the cause in force; every cause is present, with 0 when it has none. */
export class DelayByCauseDto implements Record<DelayCause, number> {
    @ApiProperty({ type: 'integer', description: 'Late deliveries whose cause in force is `driver_controllable`' })
    driver_controllable!: number;

    @ApiProperty({ type: 'integer', description: 'Late deliveries whose cause in force is `impossible_route`' })
    impossible_route!: number;

    @ApiProperty({ type: 'integer', description: 'Late deliveries whose cause in force is `vehicle_failure`' })
    vehicle_failure!: number;

    @ApiProperty({ type: 'integer', description: 'Late deliveries whose cause in force is `customer_change`' })
    customer_change!: number;

    @ApiProperty({ type: 'integer', description: 'Late deliveries whose cause in force is `force_majeure`' })
    force_majeure!: number;

    @ApiProperty({ type: 'integer', description: 'Late deliveries whose cause in force is `other_external`' })
    other_external!: number;

    @ApiProperty({ type: 'integer', description: 'Late deliveries whose cause in force is `unattributed`' })
    unattributed!: number;
}

export class DelayTrendPointDto {
    @ApiProperty({ type: String, description: "Day, or Monday of the week, the promise expired" })
    period!: string;

    @ApiProperty({ type: 'integer', description: "Opportunities" })
    opportunities!: number;

    @ApiProperty({ type: 'integer', description: "Late" })
    late!: number;

    @ApiProperty({ type: 'integer', description: "Confirmed under the driver’s control" })
    attributable!: number;

    @ApiProperty({ type: 'integer', description: "Without cause" })
    unattributed!: number;

    @ApiProperty({ type: 'number', format: 'double', nullable: true, description: "Rate of the period" })
    value!: number | null;
}

export class DriverDelayReportDto extends DelayFiguresDto {
    @ApiProperty({ type: String, description: "Version of the calculation" })
    ruleVersion!: string;

    @ApiProperty({ type: String, format: 'date-time', description: "Moment of the calculation" })
    asOf!: Date;

    @ApiProperty({ type: String, description: "First day of the range" })
    from!: string;

    @ApiProperty({ type: String, description: "Last day of the range" })
    to!: string;

    @ApiProperty({ type: String, description: "`percentage`" })
    unit!: string;

    @ApiProperty({ type: () => DelayByCauseDto, description: "Late deliveries by the cause in force" })
    byCause!: DelayByCauseDto;

    @ApiProperty({ type: 'integer', description: "Expired deliveries no driver could execute (not in the rate)" })
    notExecutable!: number;

    @ApiProperty({ type: 'integer', description: "Executable ones marked as delivered with no closing time: they cannot be judged (not in the rate)" })
    withoutClosingTime!: number;

    @ApiProperty({ type: () => [DelayTrendPointDto], description: "The same figures by period" })
    trend!: DelayTrendPointDto[];
}

export class DriverDelayRowDto extends DelayFiguresDto {
    @ApiProperty({ type: 'integer', description: "Driver" })
    driverId!: number;

    @ApiProperty({ type: String, description: "Name; the list is ordered by it" })
    driverName!: string;
}

export class DriverDelayRowsDto extends PaginationResponseDto<DriverDelayRowDto> {
    @ApiProperty({ type: () => [DriverDelayRowDto], description: 'Drivers of the page, by name' })
    declare data: DriverDelayRowDto[];
}

export class DelayCaseDto {
    @ApiProperty({ type: 'integer', description: "Late delivery" })
    dispatchId!: number;

    @ApiProperty({ type: String, nullable: true, description: "Tracking code" })
    trackingCode!: string | null;

    @ApiProperty({ type: 'integer', description: "Driver who held it when the promise expired" })
    driverId!: number;

    @ApiProperty({ type: String, description: "Name" })
    driverName!: string;

    @ApiProperty({ type: 'integer', description: "Route" })
    routeBatchId!: number;

    @ApiProperty({ type: 'integer', nullable: true, description: "Zone" })
    zoneId!: number | null;

    @ApiProperty({ type: String, description: "`morning` or `afternoon`" })
    shift!: string;

    @ApiProperty({ type: String, format: 'date-time', description: "Start of the measured promise" })
    windowStart!: Date;

    @ApiProperty({ type: String, format: 'date-time', description: "End of the measured promise" })
    windowEnd!: Date;

    @ApiProperty({ type: String, description: "Current status of the delivery" })
    status!: string;

    @ApiProperty({ type: String, format: 'date-time', nullable: true, description: "When it was closed" })
    closedAt!: Date | null;

    @ApiProperty({ type: String, description: "Cause in force; `unattributed` when nobody confirmed one" })
    cause!: string;

    @ApiProperty({ type: String, nullable: true, description: "Reason of that confirmation" })
    causeReason!: string | null;

    @ApiProperty({ type: 'integer', nullable: true, description: "Who confirmed" })
    confirmedByUserId!: number | null;

    @ApiProperty({ type: String, format: 'date-time', nullable: true, description: "When" })
    confirmedAt!: Date | null;
}

export class DelayCasesDto extends PaginationResponseDto<DelayCaseDto> {
    @ApiProperty({ type: () => [DelayCaseDto], description: 'Late deliveries of the page, oldest promise first' })
    declare data: DelayCaseDto[];
}

export class DelayCauseEntryDto {
    @ApiProperty({ type: String, description: "Confirmed cause" })
    cause!: string;

    @ApiProperty({ type: String, description: "Why" })
    reason!: string;

    @ApiProperty({ type: 'integer', description: "Driver held responsible at that time" })
    driverId!: number;

    @ApiProperty({ type: 'integer', description: "Who confirmed" })
    confirmedByUserId!: number;

    @ApiProperty({ type: String, format: 'date-time', description: "When" })
    confirmedAt!: Date;
}

export class DelayCauseHistoryDto {
    @ApiProperty({ type: () => [DelayCauseEntryDto], description: "Every confirmation, the oldest first" })
    data!: DelayCauseEntryDto[];
}

export class DelayCauseConfirmedDto {
    @ApiProperty({ type: 'integer', description: "Delivery (entity of the audit record)" })
    id!: number;

    @ApiProperty({ type: 'integer', description: "Delivery" })
    dispatchId!: number;

    @ApiProperty({ type: 'integer', description: "Driver the indicator holds for it" })
    driverId!: number;

    @ApiProperty({ type: String, description: "Confirmed cause" })
    cause!: string;

    @ApiProperty({ type: String, description: "Why" })
    reason!: string;

    @ApiProperty({ type: 'integer', description: "Who confirmed" })
    confirmedByUserId!: number;

    @ApiProperty({ type: String, format: 'date-time', description: "When" })
    confirmedAt!: Date;
}
