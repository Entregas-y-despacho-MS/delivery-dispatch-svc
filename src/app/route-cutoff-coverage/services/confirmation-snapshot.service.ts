import { Injectable, Logger } from '@nestjs/common';
import { SettingsService } from '../../../modules/settings/services/settings.service.js';
import { validateSettingValue } from '../../../modules/settings/utils/setting-value.validator.js';
import { loadFinalReviewSettings, shiftDateOfMilestone } from '../../final-review/domain/final-review-timeline.js';
import { localDate, localInstant } from '../../planning/domain/operating-calendar.js';
import { nearestMinute } from '../../scheduler/domain/task-schedule.js';
import type { ScheduledTaskContext } from '../../scheduler/ports/scheduled-task.js';
import { buildConfirmationUniverse, CONFIRMATION_ELIGIBILITY_RULE_VERSION } from '../domain/confirmation-universe.js';
import { ConfirmationSnapshotRepository } from '../repositories/confirmation-snapshot.repository.js';

export interface ConfirmationSnapshotSummary {
    status: 'executed' | 'already_taken' | 'not_review_day' | 'blocked';
    shiftDate: string | null;
    planningCutoffId: number | null;
    eligible: number;
    covered: number;
    excluded: number;
}

/**
 * The fixed cutoff of «share of eligible dispatches with a confirmed route»: at the confirmation deadline of the operating day
 * before a route day, it freezes who had to be on a route and who was. It only runs on the clock: a cutoff that did not run
 * leaves the day without data, because the state at that hour cannot be rebuilt later.
 */
@Injectable()
export class ConfirmationSnapshotService {
    private readonly logger = new Logger(ConfirmationSnapshotService.name);

    constructor(
        private readonly settings: SettingsService,
        private readonly repository: ConfirmationSnapshotRepository,
    ) {}

    async run(context: ScheduledTaskContext): Promise<ConfirmationSnapshotSummary> {
        const empty: ConfirmationSnapshotSummary = { status: 'blocked', shiftDate: null, planningCutoffId: null, eligible: 0, covered: 0, excluded: 0 };
        const review = await loadFinalReviewSettings(this.settings);
        // Only what the cutoff reads is required: another planning setting being wrong must not leave the day without data.
        const windowValue = (await this.settings.getString('promise_response_window_minutes', '')).trim();
        const validWindow = windowValue !== '' && validateSettingValue('promise_response_window_minutes', windowValue) === null;
        if (context.occurrence === null || !review.ok || !validWindow) {
            this.logger.warn('The confirmation cutoff did not run: it needs its scheduled occurrence, the review times, the calendar and the customer response window.');
            return empty;
        }

        const { finalReviewEndTime, calendar } = review.values!;
        // The ticker decides with the nearest minute; the cutoff is the configured time itself, not the instant of the tick.
        const tick = nearestMinute(context.startedAt);
        const shiftDate = shiftDateOfMilestone('review-end', tick, calendar);
        if (shiftDate === null) return { ...empty, status: 'not_review_day' };
        const cutoffAt = localInstant(localDate(tick), finalReviewEndTime);
        const windowMinutes = Number(windowValue);
        const occurrence = context.occurrence;

        return await this.repository.inSnapshot(async (manager) => {
            const planningCutoffId = await this.repository.insertHeader(manager, {
                shiftDate, cutoffAt, occurrence, reviewEndTime: finalReviewEndTime,
                eligibilityRuleVersion: CONFIRMATION_ELIGIBILITY_RULE_VERSION, windowMinutes,
            });
            if (planningCutoffId === null) return { ...empty, status: 'already_taken' as const, shiftDate };

            const entries = buildConfirmationUniverse(await this.repository.readUniverse(manager, shiftDate, cutoffAt), cutoffAt, windowMinutes);
            await this.repository.insertEntries(manager, planningCutoffId, entries);
            const eligible = entries.filter((entry) => entry.universeStatus === 'eligible').length;
            const covered = entries.filter((entry) => entry.routeConfirmedAtCutoff).length;
            this.logger.log(`Confirmation cutoff ${planningCutoffId} for ${shiftDate}: ${covered} of ${eligible} eligible with a confirmed route.`);
            return { status: 'executed' as const, shiftDate, planningCutoffId, eligible, covered, excluded: entries.length - eligible };
        });
    }
}
