import { Module } from '@nestjs/common';
import { KpiRulesModule } from '../kpi-rules/kpi-rules.module.js';
import { PickupAppointmentKpiController } from './controllers/pickup-appointment-kpi.controller.js';
import { PickupAppointmentKpiRepository } from './repositories/pickup-appointment-kpi.repository.js';
import { PickupAppointmentKpiService } from './services/pickup-appointment-kpi.service.js';

/** ST-387.2 (ES-387, KPI 6): supplier-pickup appointments met inside the accepted window. Read-only: it owns no table and has no cache. */
@Module({
    imports: [KpiRulesModule],
    controllers: [PickupAppointmentKpiController],
    providers: [PickupAppointmentKpiRepository, PickupAppointmentKpiService],
    exports: [PickupAppointmentKpiRepository],
})
export class PickupAppointmentKpiModule {}
