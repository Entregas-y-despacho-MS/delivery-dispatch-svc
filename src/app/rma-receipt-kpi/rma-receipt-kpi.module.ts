import { Module } from '@nestjs/common';
import { KpiRulesModule } from '../kpi-rules/kpi-rules.module.js';
import { RmaReceiptKpiController } from './controllers/rma-receipt-kpi.controller.js';
import { RmaReceiptKpiRepository } from './repositories/rma-receipt-kpi.repository.js';
import { RmaReceiptKpiService } from './services/rma-receipt-kpi.service.js';

/** ST-387.2 (ES-387, KPI 7): median days from approval to physical receipt of an RMA. Read-only: it owns no table and has no cache. */
@Module({
    imports: [KpiRulesModule],
    controllers: [RmaReceiptKpiController],
    providers: [RmaReceiptKpiRepository, RmaReceiptKpiService],
})
export class RmaReceiptKpiModule {}
