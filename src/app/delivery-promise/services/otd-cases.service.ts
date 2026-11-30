import { Injectable } from '@nestjs/common';
import { OPERATING_TIME_ZONE } from '../../../modules/dispatch/dispatches/utils/operating-date.util.js';
import { assertSlaRange } from '../../sla-report/domain/sla-date-range.js';
import { OTD_DATE_BASIS, OtdBasis } from '../domain/otd-basis.js';
import { appliedFilters } from '../domain/otd-metrics.js';
import type { OtdCaseOutcome } from '../domain/otd-series.js';
import { PROMISE_OTD_RULE_VERSION } from '../domain/promise-otd-rule.js';
import { CASES_MAX_LIMIT } from '../dto/delivery-promise-params.dto.js';
import type { OtdCaseDto, OtdCasesDto } from '../dto/otd-cases.dto.js';
import type { DeliveryPromiseFilters } from '../repositories/delivery-promise.sql.js';
import { OtdCasesRepository, type OtdCaseRow } from '../repositories/otd-cases.repository.js';

const DEFAULT_LIMIT = 20;

function toCase(row: OtdCaseRow): OtdCaseDto {
    return {
        dispatchId: row.dispatchId,
        trackingCode: row.trackingCode,
        outcome: row.outcome,
        status: row.status,
        promise: {
            windowStart: row.windowStart.toISOString(),
            windowEnd: row.windowEnd.toISOString(),
            source: row.source,
            requestedBy: row.requestedBy,
            promiseCount: row.promiseCount,
            replacedAfterExpiry: row.replacedAfterExpiry,
            reconstructed: row.reconstructed,
        },
        shift: row.shift,
        closedAt: row.closedAt ? row.closedAt.toISOString() : null,
        minutesOverdue: row.minutesOverdue,
        zoneId: row.zoneId,
        zoneName: row.zoneName,
        serviceLevelId: row.serviceLevelId,
        serviceLevelName: row.serviceLevelName,
        cancellation: row.cancelledAt ? { cancelledAt: row.cancelledAt.toISOString(), source: row.cancellationSource ?? '', requestedBy: row.cancellationRequestedBy } : null,
    };
}

/**
 * ST-383.2 — the cases behind the OTD, paginated: the very deliveries the rate counts (or, on request, the ones a
 * cancellation left out), each with the promise that was measured, so a figure of the dashboard can be audited one
 * delivery at a time. Nothing is cached.
 */
@Injectable()
export class OtdCasesService {
    constructor(private readonly repository: OtdCasesRepository) {}

    async getCases(filters: DeliveryPromiseFilters, outcome: OtdCaseOutcome | undefined, page: number = 1, limit: number = DEFAULT_LIMIT, now: Date = new Date()): Promise<OtdCasesDto> {
        assertSlaRange(filters.from, filters.to);
        const size = Math.min(Math.max(limit, 1), CASES_MAX_LIMIT);
        const [total, rows] = await Promise.all([
            this.repository.count(filters, now, outcome ?? null),
            this.repository.page(filters, now, outcome ?? null, size, (page - 1) * size),
        ]);
        return {
            from: filters.from,
            to: filters.to,
            outcome: outcome ?? null,
            ruleVersion: PROMISE_OTD_RULE_VERSION,
            dateBasis: OTD_DATE_BASIS[OtdBasis.PROMISE],
            timeZone: OPERATING_TIME_ZONE,
            asOf: now.toISOString(),
            filters: appliedFilters(filters),
            data: rows.map(toCase),
            meta: { page, limit: size, pages: Math.ceil(total / size), total },
        };
    }
}
