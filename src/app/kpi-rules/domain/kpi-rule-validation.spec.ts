import { describe, expect, it } from 'vitest';
import { alertViolation, limitsViolation, scopeViolation } from './kpi-rule-validation.js';
import { KpiBetterDirection } from './kpi-status.js';

const HIGHER = KpiBetterDirection.HIGHER;
const LOWER = KpiBetterDirection.LOWER;

describe('limitsViolation', () => {
    it('accepts the critical limit on the worse side of the target, or equal to it', () => {
        expect(limitsViolation({ direction: HIGHER, unit: 'percent', targetValue: 90, criticalValue: 80 })).toBeNull();
        expect(limitsViolation({ direction: HIGHER, unit: 'percent', targetValue: 90, criticalValue: 90 })).toBeNull();
        expect(limitsViolation({ direction: LOWER, unit: 'percent', targetValue: 5, criticalValue: 10 })).toBeNull();
        expect(limitsViolation({ direction: LOWER, unit: 'days', targetValue: 3, criticalValue: 3 })).toBeNull();
    });

    it('rejects a critical limit on the better side of the target, by direction', () => {
        expect(limitsViolation({ direction: HIGHER, unit: 'percent', targetValue: 80, criticalValue: 90 })).toMatch(/upward/);
        expect(limitsViolation({ direction: LOWER, unit: 'percent', targetValue: 10, criticalValue: 5 })).toMatch(/downward/);
    });

    it('rejects a percentage above 100 but not a rate per 100 vehicle-days or days', () => {
        expect(limitsViolation({ direction: HIGHER, unit: 'percent', targetValue: 101, criticalValue: 80 })).toMatch(/100/);
        expect(limitsViolation({ direction: LOWER, unit: 'percent', targetValue: 5, criticalValue: 120 })).toMatch(/100/);
        expect(limitsViolation({ direction: LOWER, unit: 'per_100_vehicle_days', targetValue: 5, criticalValue: 120 })).toBeNull();
        expect(limitsViolation({ direction: LOWER, unit: 'days', targetValue: 5, criticalValue: 120 })).toBeNull();
    });
});

describe('alertViolation', () => {
    it('accepts both or none', () => {
        expect(alertViolation({})).toBeNull();
        expect(alertViolation({ alertCountThreshold: null, alertWindowDays: null })).toBeNull();
        expect(alertViolation({ alertCountThreshold: 3, alertWindowDays: 7 })).toBeNull();
    });

    it('rejects one without the other', () => {
        expect(alertViolation({ alertCountThreshold: 3 })).not.toBeNull();
        expect(alertViolation({ alertCountThreshold: null, alertWindowDays: 7 })).not.toBeNull();
    });
});

describe('scopeViolation', () => {
    it('accepts a global rule without justification and a zone exception with one', () => {
        expect(scopeViolation({})).toBeNull();
        expect(scopeViolation({ deliveryZoneId: null, exceptionJustification: null })).toBeNull();
        expect(scopeViolation({ deliveryZoneId: 4, exceptionJustification: 'Zona rural, rutas largas' })).toBeNull();
    });

    it('rejects an exception without justification, blank included', () => {
        expect(scopeViolation({ deliveryZoneId: 4 })).not.toBeNull();
        expect(scopeViolation({ deliveryZoneId: 4, exceptionJustification: '   ' })).not.toBeNull();
    });

    it('rejects a justification on the global rule', () => {
        expect(scopeViolation({ exceptionJustification: 'algo' })).not.toBeNull();
    });
});
