import { Injectable, Logger } from '@nestjs/common';
import { OperationalAlertsService } from '../../../modules/operational-alerts/services/operational-alerts.service.js';
import { todayInOperatingTimeZone } from '../../../modules/dispatch/dispatches/utils/operating-date.util.js';
import { OperationalAlertKindEnum, OperationalAlertSeverityEnum } from '../../../shared/enums/operational-alert.enum.js';
import { alertWindow, buildAlertDetail, reachesThreshold } from '../domain/kpi-event-alert.js';
import { KpiRulesRepository } from '../repositories/kpi-rules.repository.js';
import { KpiEventCounters } from './kpi-event-counters.service.js';

export interface KpiEventAlertsRun {
    /** Rules with an extra alert whose event is counted. */
    evaluated: number;
    /** Rules whose count reached the threshold (the alert is raised unless one is already open or was acknowledged today). */
    reached: number;
    /** Rules that could not be evaluated: the count failed. */
    failed: number;
}

/**
 * ST-388.2 (ES-388) — the extra alert of a rule: «N events in M days». The rule in force today decides (a past rule never alerts), the
 * window is the M Bolivia days that end today, and the alert is the operational alert of ES-66 (`kpi_event_count`), so it reaches the
 * supervisors the same way the others do. It counts events: the status and the value of the indicator are not read here and the count
 * is never shown as the indicator.
 *
 * An indicator that counts by subject (the vehicle breakdowns, one alert per plate) raises one alert for each subject that reaches
 * the threshold, from the global rule.
 *
 * Scope: the global rule counts every zone together (alert without zone); the exception of a zone counts that zone only. The one of a
 * zone is skipped for an indicator whose events have no zone. An indicator without a counter (its event is not defined yet) is skipped.
 */
@Injectable()
export class KpiEventAlertsService {
    private readonly logger = new Logger(KpiEventAlertsService.name);

    constructor(
        private readonly rules: KpiRulesRepository,
        private readonly counters: KpiEventCounters,
        private readonly alerts: OperationalAlertsService,
    ) {}

    async evaluate(now: Date = new Date()): Promise<KpiEventAlertsRun> {
        const today = todayInOperatingTimeZone(now);
        const run: KpiEventAlertsRun = { evaluated: 0, reached: 0, failed: 0 };
        for (const { kpiId, code, rule } of await this.rules.findAlertRulesInForce(today)) {
            const counter = this.counters.for(code);
            if (counter === null || (rule.deliveryZoneId !== null && !counter.supportsZone)) continue;
            const threshold = rule.alertCountThreshold!;
            const windowDays = rule.alertWindowDays!;
            const window = alertWindow(today, windowDays);
            try {
                if (counter.countBySubject) {
                    const subjects = await counter.countBySubject(window);
                    run.evaluated += 1;
                    for (const subject of subjects.filter(({ total }) => reachesThreshold(total, threshold))) {
                        run.reached += 1;
                        await this.alerts.raise({
                            kind: OperationalAlertKindEnum.KPI_EVENT_COUNT,
                            severity: OperationalAlertSeverityEnum.WARNING,
                            zoneId: null,
                            vehicleId: subject.vehicleId,
                            kpiId,
                            detail: {
                                ...buildAlertDetail({ kpiCode: code, ruleVersionId: rule.ruleVersionId, eventCount: subject.total, threshold, windowDays, scope: 'global', window }),
                                vehicleId: subject.vehicleId,
                                plate: subject.plate,
                            },
                        });
                    }
                    continue;
                }
                const eventCount = await counter.count(window, rule.deliveryZoneId);
                run.evaluated += 1;
                if (!reachesThreshold(eventCount, threshold)) continue;
                run.reached += 1;
                await this.alerts.raise({
                    kind: OperationalAlertKindEnum.KPI_EVENT_COUNT,
                    severity: OperationalAlertSeverityEnum.WARNING,
                    zoneId: rule.deliveryZoneId,
                    kpiId,
                    detail: buildAlertDetail({ kpiCode: code, ruleVersionId: rule.ruleVersionId, eventCount, threshold, windowDays, scope: rule.deliveryZoneId === null ? 'global' : 'zone', window }),
                });
            } catch (error) {
                run.failed += 1;
                this.logger.error(`Extra alert of ${code} (rule ${rule.ruleVersionId}) could not be evaluated.`, error as Error);
            }
        }
        return run;
    }
}
