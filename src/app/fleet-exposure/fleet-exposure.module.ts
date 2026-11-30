import { Module } from '@nestjs/common';
import { KpiRulesModule } from '../kpi-rules/kpi-rules.module.js';
import { DriverDelaysController } from './controllers/driver-delays.controller.js';
import { FleetFailuresController } from './controllers/fleet-failures.controller.js';
import { DriverDelaysRepository } from './repositories/driver-delays.repository.js';
import { FleetFailuresRepository } from './repositories/fleet-failures.repository.js';
import { DriverDelaysService } from './services/driver-delays.service.js';
import { FleetFailuresService } from './services/fleet-failures.service.js';

/** ST-386.2 (ES-386): failures of the fleet per vehicle-day and delays confirmed as under the driver's control. */
@Module({
    imports: [KpiRulesModule],
    controllers: [FleetFailuresController, DriverDelaysController],
    providers: [FleetFailuresRepository, DriverDelaysRepository, FleetFailuresService, DriverDelaysService],
})
export class FleetExposureModule {}
