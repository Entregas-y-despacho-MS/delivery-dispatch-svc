import { describe, expect, it, vi } from 'vitest';
import { OperationalAlertKindEnum, OperationalAlertSeverityEnum } from '../../../shared/enums/operational-alert.enum.js';
import type { KpiRule } from '../domain/kpi-rule.js';
import { KpiEventAlertsService } from './kpi-event-alerts.service.js';

const NOW = new Date('2026-11-30T15:00:00Z');

function rule(overrides: Partial<KpiRule> = {}): KpiRule {
    return {
        ruleVersionId: 21, deliveryZoneId: null, targetValue: 5, criticalValue: 10, minSample: 10, evaluationWindowDays: 30, alertCountThreshold: 3, alertWindowDays: 7,
        changeReason: 'x', exceptionJustification: null, validFrom: '2026-11-01', validTo: null, ...overrides,
    };
}

function build(rules: { kpiId: number; code: string; rule: KpiRule }[], counter: { supportsZone: boolean; count: ReturnType<typeof vi.fn> } | null) {
    const repo = { findAlertRulesInForce: vi.fn().mockResolvedValue(rules) };
    const counters = { for: vi.fn().mockReturnValue(counter) };
    const alerts = { raise: vi.fn().mockResolvedValue(undefined) };
    return { repo, counters, alerts, service: new KpiEventAlertsService(repo as never, counters as never, alerts as never) };
}

const incidents = (count: number) => ({ supportsZone: true, count: vi.fn().mockResolvedValue(count) });

describe('KpiEventAlertsService', () => {
    it('reads the rules in force today and counts the days that end today', async () => {
        const counter = incidents(0);
        const { repo, service } = build([{ kpiId: 3, code: 'execution_incident_rate', rule: rule() }], counter);
        await service.evaluate(NOW);
        expect(repo.findAlertRulesInForce).toHaveBeenCalledWith('2026-11-30');
        expect(counter.count).toHaveBeenCalledWith({ from: '2026-11-24', to: '2026-11-30' }, null);
    });

    it('raises a kpi_event_count warning with the count apart from any value when the threshold is reached', async () => {
        const { alerts, service } = build([{ kpiId: 3, code: 'execution_incident_rate', rule: rule() }], incidents(4));
        await expect(service.evaluate(NOW)).resolves.toEqual({ evaluated: 1, reached: 1, failed: 0 });
        expect(alerts.raise).toHaveBeenCalledWith({
            kind: OperationalAlertKindEnum.KPI_EVENT_COUNT, severity: OperationalAlertSeverityEnum.WARNING, zoneId: null, kpiId: 3,
            detail: { kpiCode: 'execution_incident_rate', ruleVersionId: 21, eventCount: 4, threshold: 3, windowDays: 7, scope: 'global', from: '2026-11-24', to: '2026-11-30' },
        });
    });

    it('does not raise below the threshold', async () => {
        const { alerts, service } = build([{ kpiId: 3, code: 'execution_incident_rate', rule: rule() }], incidents(2));
        await expect(service.evaluate(NOW)).resolves.toEqual({ evaluated: 1, reached: 0, failed: 0 });
        expect(alerts.raise).not.toHaveBeenCalled();
    });

    it('counts a zone exception in its own zone and raises it under that zone', async () => {
        const counter = incidents(5);
        const { alerts, service } = build([{ kpiId: 3, code: 'execution_incident_rate', rule: rule({ deliveryZoneId: 8, exceptionJustification: 'Zona rural' }) }], counter);
        await service.evaluate(NOW);
        expect(counter.count).toHaveBeenCalledWith(expect.anything(), 8);
        expect(alerts.raise).toHaveBeenCalledWith(expect.objectContaining({ zoneId: 8, detail: expect.objectContaining({ scope: 'zone' }) }));
    });

    it('skips the exception of a zone for an indicator whose events have no zone', async () => {
        const counter = { supportsZone: false, count: vi.fn().mockResolvedValue(9) };
        const { alerts, service } = build([{ kpiId: 6, code: 'pickup_appointment_compliance', rule: rule({ deliveryZoneId: 8, exceptionJustification: 'x' }) }], counter);
        await expect(service.evaluate(NOW)).resolves.toEqual({ evaluated: 0, reached: 0, failed: 0 });
        expect(counter.count).not.toHaveBeenCalled();
        expect(alerts.raise).not.toHaveBeenCalled();
    });

    it('skips an indicator whose event is not defined yet', async () => {
        const { alerts, service } = build([{ kpiId: 7, code: 'rma_receipt_median_days', rule: rule() }], null);
        await expect(service.evaluate(NOW)).resolves.toEqual({ evaluated: 0, reached: 0, failed: 0 });
        expect(alerts.raise).not.toHaveBeenCalled();
    });

    it('keeps going when one count fails', async () => {
        const failing = { supportsZone: true, count: vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce(5) };
        const { alerts, service } = build([
            { kpiId: 3, code: 'execution_incident_rate', rule: rule({ ruleVersionId: 1 }) },
            { kpiId: 3, code: 'execution_incident_rate', rule: rule({ ruleVersionId: 2, deliveryZoneId: 4, exceptionJustification: 'x' }) },
        ], failing);
        await expect(service.evaluate(NOW)).resolves.toEqual({ evaluated: 1, reached: 1, failed: 1 });
        expect(alerts.raise).toHaveBeenCalledTimes(1);
    });
});
