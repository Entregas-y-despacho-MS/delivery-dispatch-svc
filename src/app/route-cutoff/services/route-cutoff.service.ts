import { Injectable, Logger } from '@nestjs/common';
import { SettingsService } from '../../../modules/settings/services/settings.service.js';
import { OsrmPort } from '../../../plugins/osrm/osrm.port.js';
import { PlanningSettingsMissingException } from '../../planning/exceptions/index.js';
import { localDate, previousOperatingDay, routeDayFrom } from '../../planning/domain/operating-calendar.js';
import { loadPlanningSettings } from '../../planning/domain/planning-settings.js';
import type { PlanVehicle } from '../../planning/domain/plan-types.js';
import { PlanCandidatesRepository } from '../../planning/services/plan-candidates.repository.js';
import { PlanningAlertsService } from '../../planning/services/planning-alerts.service.js';
import { CutoffSnapshotService } from '../../planning-snapshots/services/cutoff-snapshot.service.js';
import type { ScheduledTaskContext } from '../../scheduler/ports/scheduled-task.js';
import { buildSimParams } from '../domain/cutoff-sim-params.js';
import { splitPlanByGroup } from '../domain/cutoff-groups.js';
import { reoptimizeCutoff } from '../domain/cutoff-reoptimization.js';
import type { CutoffStop } from '../domain/cutoff-types.js';
import type { RouteCutoffSummaryDto } from '../dto/route-cutoff-summary.dto.js';
import { CutoffBatchesRepository } from './cutoff-batches.repository.js';
import { CutoffMatricesService } from './cutoff-matrices.service.js';
import { RouteCutoffWriterService } from './route-cutoff-writer.service.js';

/**
 * One run of the D-1 cutoff (ST-51.3, D-11): read the provisional batches of the next route day,
 * reoptimize inside the promises, and persist one group (day, zone, warehouse) per transaction.
 *
 * Idempotent by data: it only takes `provisional` batches, so a second run finds nothing new, and
 * a group that changed under it is left as it was for the next run.
 */
@Injectable()
export class RouteCutoffService {
    private readonly logger = new Logger(RouteCutoffService.name);

    constructor(
        private readonly settings: SettingsService,
        private readonly batches: CutoffBatchesRepository,
        private readonly candidates: PlanCandidatesRepository,
        private readonly osrm: OsrmPort,
        private readonly matrices: CutoffMatricesService,
        private readonly writer: RouteCutoffWriterService,
        private readonly alerts: PlanningAlertsService,
        private readonly snapshots: CutoffSnapshotService,
    ) {}

    async run(context: ScheduledTaskContext): Promise<RouteCutoffSummaryDto> {
        const manual = context.trigger === 'manual';

        const loaded = await loadPlanningSettings(this.settings);
        if (!loaded.ok) {
            await this.alerts.raise('settings_missing', {
                missingKeys: loaded.missingKeys,
                invalidKeys: loaded.invalidKeys,
                configurationProblem: loaded.configurationProblem,
            });
            if (manual) {
                throw new PlanningSettingsMissingException(loaded.missingKeys, loaded.invalidKeys, loaded.configurationProblem);
            }
            return emptySummary('blocked', null, loaded.missingKeys);
        }
        const settings = loaded.values!;

        const now = context.startedAt;
        const today = localDate(now);
        // The cutoff of a route day is the previous operating day at `route_cutoff_time`: the clock ticks
        // every day, so a run on a weekend or holiday must not close Monday early. A manual run (a demo)
        // always works on the next operating day.
        // DEMO_SAME_DAY: `routeDayFrom` is today itself when it operates (a scheduled run still waits for D-1).
        const shiftDate = routeDayFrom(today, settings.calendar);
        if (!manual && previousOperatingDay(shiftDate, settings.calendar) !== today) {
            return emptySummary('not_cutoff_day', null, []);
        }

        // ST-302.2: the universe of the cutoff is frozen first, before anything is reorganized. If it cannot be saved the
        // run fails with nothing changed; running it again is safe because the snapshot is kept once per occurrence.
        await this.snapshots.capture({
            shiftDate,
            now,
            windowMinutes: settings.promiseRules.promiseResponseWindowMinutes,
            manual,
            occurrence: context.occurrence,
        });

        const read = await this.batches.findProvisionalBatches(shiftDate);
        const summary = emptySummary('executed', shiftDate, []);
        summary.skippedBatchIds = read.skippedBatchIds;
        for (const batchId of read.skippedBatchIds) {
            await this.alerts.raise('cutoff_batch_skipped', { routeBatchId: batchId, shiftDate });
        }
        if (read.batches.length === 0) {
            return { ...summary, status: 'nothing_to_process' };
        }

        const processed = read.batches.map((batch) => batch.routeBatchId);
        const [fleet, warehouses, occupiedVehicleIds] = await Promise.all([
            this.candidates.findVehicles(),
            this.candidates.findWarehouses(),
            this.batches.findOccupiedVehicleIds(shiftDate, [...processed, ...read.skippedBatchIds]),
        ]);

        // Every matrix is asked for before anything is written: if OSRM is down, nothing changed.
        const travelFor = this.matrices.travelFor(await this.matrices.load(read.batches, warehouses));

        const plan = reoptimizeCutoff({
            now,
            settings,
            batches: read.batches,
            fleet,
            occupiedVehicleIds,
            maxStopsPerBatch: Math.max(1, this.osrm.tableMaxCoordinates - 1),
            travelFor,
        });

        const stopsById = new Map<number, CutoffStop>();
        for (const batch of read.batches) for (const stop of batch.stops) stopsById.set(stop.dispatch.dispatchId, stop);

        let failedGroups = 0;
        for (const group of splitPlanByGroup(plan, read.batches)) {
            const params = buildSimParams(settings, travelFor(group.warehouseId, group.zoneId));
            const zone = read.batches.find((batch) => batch.zoneId === group.zoneId)!;
            const zoneDetail = { zoneId: zone.zoneId, zoneCode: zone.zoneCode, zoneName: zone.zoneName };
            try {
                const written = await this.applyWithRetry(group, {
                    trigger: manual ? 'manual' : 'scheduled',
                    occurrence: context.occurrence,
                    fleet: fleet as PlanVehicle[],
                    params,
                    stopsById,
                });

                if (written.status === 'stale') {
                    summary.staleGroups += 1;
                    await this.alerts.raise('cutoff_group_stale', { ...zoneDetail, shiftDate, reasons: written.staleReasons.map((r) => r.code) });
                    continue;
                }
                for (const batch of written.batches) {
                    if (batch.failures.length === 0) {
                        summary.pendingFinalReviewBatchIds.push(batch.routeBatchId);
                    } else {
                        const reasons = batch.failures.map((failure) => failure.code);
                        summary.failedBatches.push({ routeBatchId: batch.routeBatchId, reasons });
                        await this.alerts.raise('cutoff_batch_failed', { ...zoneDetail, shiftDate, routeBatchId: batch.routeBatchId, reasons });
                    }
                }
                summary.createdBatchIds.push(...written.createdBatchIds);
                summary.cancelledBatchIds.push(...written.cancelledBatchIds);
                summary.releasedDispatchIds.push(...written.releasedDispatchIds);
                summary.remnantBatchIds.push(...written.remnantBatchIds);
                if (written.remnantDispatchIds.length > 0) {
                    await this.alerts.raise('cutoff_window_open', {
                        ...zoneDetail,
                        shiftDate,
                        remnantBatchIds: written.remnantBatchIds,
                        dispatchIds: written.remnantDispatchIds,
                    });
                }
            } catch (error) {
                // One group failing (a lock timeout...) must not lose the others; its batches stay provisional.
                failedGroups += 1;
                this.logger.error(`Cutoff of group ${group.key} failed: ${error instanceof Error ? error.message : String(error)}`);
            }
        }

        this.logger.log(
            `Route cutoff (${manual ? 'manual' : 'scheduled'}) for ${shiftDate}: ` +
            `${summary.pendingFinalReviewBatchIds.length} to review, ${summary.failedBatches.length} failed validation, ` +
            `${summary.remnantBatchIds.length} remnants, ${summary.releasedDispatchIds.length} released, ` +
            `${summary.staleGroups} stale groups.`,
        );
        // Throwing records a failed run; re-running is safe because the cutoff only takes provisional batches.
        if (failedGroups > 0) throw new Error(`Route cutoff: ${failedGroups} group(s) could not be written`);
        return summary;
    }

    /**
     * One group in one transaction, retried when Postgres picks it as the victim of a deadlock. The cutoff
     * locks the batch and then its orders, while the handling of a shipment change (ST-72.5) locks the order
     * and then raises the version of its batch: the two can wait on each other. The aborted transaction
     * leaves nothing behind, so trying again is safe.
     */
    private async applyWithRetry(
        group: Parameters<RouteCutoffWriterService['applyGroup']>[0],
        context: Parameters<RouteCutoffWriterService['applyGroup']>[1],
    ): ReturnType<RouteCutoffWriterService['applyGroup']> {
        for (let attempt = 1; ; attempt++) {
            try {
                return await this.writer.applyGroup(group, context);
            } catch (error) {
                if (!isDeadlock(error) || attempt >= MAX_GROUP_ATTEMPTS) throw error;
                this.logger.warn(`Cutoff of group ${group.key} was a deadlock victim; attempt ${attempt + 1} of ${MAX_GROUP_ATTEMPTS}.`);
            }
        }
    }
}

/** Attempts per group when it is chosen as a deadlock victim (`40P01`). */
const MAX_GROUP_ATTEMPTS = 3;

function isDeadlock(error: unknown): boolean {
    const candidate = error as { code?: string; driverError?: { code?: string } } | null;
    return (candidate?.driverError?.code ?? candidate?.code) === '40P01';
}

function emptySummary(
    status: RouteCutoffSummaryDto['status'],
    shiftDate: string | null,
    missingKeys: string[],
): RouteCutoffSummaryDto {
    return {
        status,
        shiftDate,
        pendingFinalReviewBatchIds: [],
        failedBatches: [],
        createdBatchIds: [],
        remnantBatchIds: [],
        cancelledBatchIds: [],
        releasedDispatchIds: [],
        skippedBatchIds: [],
        staleGroups: 0,
        missingKeys,
    };
}
