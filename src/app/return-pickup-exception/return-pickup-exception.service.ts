import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { IncidentReasonNotFoundException } from '../../modules/catalog/incident-reasons/exceptions/incident-reason-not-found.exception.js';
import { DeliveryEvidencesService } from '../../modules/dispatch/delivery-evidences/services/delivery-evidences.service.js';
import { DispatchEventsService } from '../../modules/dispatch/dispatch-events/services/dispatch-events.service.js';
import { DispatchIncidentsService } from '../../modules/dispatch/dispatch-incidents/services/dispatch-incidents.service.js';
import { ReturnPickupPublicationService } from '../../modules/dispatch/return-pickup-publication/return-pickup-publication.service.js';
import type { ReturnPickupExceptionItem } from '../../modules/dispatch/return-pickup-publication/return-pickup-message.js';
import { INCIDENT_REPORTED_EVENT, assertPlausibleIncidentTime } from '../dispatch-incidents/domain/incident-report.js';
import { loadOwnedDispatch } from '../supplier-pickup/owned-dispatch.js';
import type { ReportReturnPickupExceptionDto, ReturnPickupExceptionItemDto } from './dto/report-return-pickup-exception.dto.js';
import type { ReturnPickupExceptionResponseDto } from './dto/return-pickup-exception-response.dto.js';
import { ReturnPickupExceptionConflictException, ReturnPickupExceptionInvalidException } from './exceptions/return-pickup-exception.exceptions.js';
import { RETURN_PICKUP_EXCEPTION_KIND, currentRmaRecordVersion } from './open-return-pickup-exception.js';

export { RETURN_PICKUP_EXCEPTION_KIND };

const RETURN_PICKUP_TYPE = 'warehouse_return_pickup';
/** The pickup is at the customer's door or on its way with what it collected: the only moments a difference can be found. */
const REPORTABLE_STATUSES: readonly string[] = ['in_transit', 'picked_up_in_transit'];
const MANUAL_REF_PREFIX = 'MANUAL-';
/** `reasonCode` of the contract. */
const CONTRACT_REASON_CODE = /^[A-Z][A-Z0-9_]{1,39}$/;

interface ReasonRow {
    incident_reason_id: number;
    code: string;
    criticality: 'low' | 'high';
}

/**
 * The reason of the catalog in the shape of Inventory's contract (`INC-QTY-MISMATCH` → `INC_QTY_MISMATCH`), or `null` when even that
 * does not fit it.
 */
export function contractReasonCode(code: string): string | null {
    const normalized = code.replace(/-/g, '_').toUpperCase();
    return CONTRACT_REASON_CODE.test(normalized) ? normalized : null;
}

/**
 * The items of the exception as the contract wants them: each one by exactly one of `packageId` / `itemCode`, with a real difference
 * (an item that matches is not an exception), none repeated, and, when the pickup has registered packages, each `packageId` one of them.
 * Throws 422 `RETURN_PICKUP_EXCEPTION_ITEMS_INVALID`.
 */
export function exceptionItems(items: ReturnPickupExceptionItemDto[], registeredPackageIds: readonly string[]): ReturnPickupExceptionItem[] {
    const seen = new Set<string>();
    return items.map((item, index) => {
        const invalid = (message: string) => new ReturnPickupExceptionInvalidException('RETURN_PICKUP_EXCEPTION_ITEMS_INVALID', `items[${index}] ${message}`);
        if ((item.packageId === undefined) === (item.itemCode === undefined)) throw invalid('must have exactly one of packageId and itemCode.');
        if (item.expectedQuantity === item.observedQuantity) throw invalid('has no difference: expectedQuantity and observedQuantity are equal.');
        const key = item.packageId !== undefined ? `package:${item.packageId}` : `item:${item.itemCode}`;
        if (seen.has(key)) throw invalid('is repeated.');
        seen.add(key);
        if (item.packageId !== undefined && registeredPackageIds.length > 0 && !registeredPackageIds.includes(item.packageId)) {
            throw invalid(`packageId ${item.packageId} is not one of the packages of this pickup.`);
        }
        return item.packageId !== undefined
            ? { packageId: item.packageId, expectedQuantity: item.expectedQuantity, observedQuantity: item.observedQuantity }
            : { itemCode: item.itemCode, expectedQuantity: item.expectedQuantity, observedQuantity: item.observedQuantity };
    });
}

/**
 * ST-308.4 (ES-308, RF-U23) — the driver reports that the packages or quantities of a return pickup do not match the RMA.
 *
 * In ONE transaction (the route batch and the dispatch locked in the usual order): the incident is registered in Despachos and
 * `dispatch.return_pickup.exception_reported` is queued in the outbox, so the app never waits for the broker and a rollback leaves
 * neither. The dispatch **does not change status** (what was not collected is not marked as collected, and nothing is cancelled): the
 * flow waits for Inventory's instruction, which arrives as a new version of the RMA or as its cancellation, and the coordinators are
 * told right after the commit. Until then the pickup cannot be registered as collected nor as arrived
 * (`assertNoOpenReturnPickupException`). `eventId` makes a retry answer the original result and send nothing more.
 */
@Injectable()
export class ReturnPickupExceptionService {
    constructor(
        @InjectDataSource() private readonly dataSource: DataSource,
        private readonly dispatchEvents: DispatchEventsService,
        private readonly evidences: DeliveryEvidencesService,
        private readonly incidents: DispatchIncidentsService,
        private readonly returnPickups: ReturnPickupPublicationService,
        private readonly events: EventEmitter2,
    ) {}

    async report(dispatchId: number, driverId: number, dto: ReportReturnPickupExceptionDto, now: Date = new Date()): Promise<ReturnPickupExceptionResponseDto> {
        const applied = await this.dataSource.transaction(async (manager) => await this.apply(manager, dispatchId, driverId, dto, now));
        // The incident is committed; a failing listener must not turn the answer into an error (the app would retry a done thing).
        if (applied.incidentReported) {
            try {
                this.events.emit(INCIDENT_REPORTED_EVENT, applied.incidentReported);
            } catch {
                // Nothing to undo: the coordinators still see the incident in their list.
            }
        }
        return applied.response;
    }

    private async apply(manager: EntityManager, dispatchId: number, driverId: number, dto: ReportReturnPickupExceptionDto, now: Date) {
        const dispatch = await loadOwnedDispatch(manager, dispatchId, driverId);
        if (dispatch.dispatch_type !== RETURN_PICKUP_TYPE) {
            throw new ReturnPickupExceptionConflictException('DISPATCH_NOT_RETURN_PICKUP', 'This endpoint only applies to a customer return pickup (warehouse_return_pickup).');
        }

        const previous = await this.dispatchEvents.findByClientEventId(dto.eventId, { manager });
        if (previous) {
            if (previous.dispatchId !== dispatchId || previous.metadata?.kind !== RETURN_PICKUP_EXCEPTION_KIND) {
                throw new ReturnPickupExceptionConflictException('EVENT_ID_ALREADY_USED', 'This eventId was already used for another event.');
            }
            return {
                response: {
                    dispatchId,
                    incidentId: String(previous.metadata?.incidentId),
                    status: dispatch.status,
                    recordVersion: Number(previous.metadata?.recordVersion),
                    nextStep: previous.metadata?.nextStep as ReturnPickupExceptionResponseDto['nextStep'],
                    alreadyReported: true,
                } satisfies ReturnPickupExceptionResponseDto,
                incidentReported: null,
            };
        }

        if (dispatch.source_order_ref.startsWith(MANUAL_REF_PREFIX)) {
            throw new ReturnPickupExceptionConflictException('RETURN_PICKUP_HAS_NO_RMA', 'A pickup registered by hand has no RMA: there is nobody in Inventory to tell about a difference.');
        }
        if (!REPORTABLE_STATUSES.includes(dispatch.status)) {
            throw new ReturnPickupExceptionConflictException('RETURN_PICKUP_EXCEPTION_NOT_ALLOWED', `A difference can only be reported while the pickup is in_transit or picked_up_in_transit (current status: ${dispatch.status}).`);
        }

        const occurredAt = new Date(dto.occurredAt);
        try {
            assertPlausibleIncidentTime(occurredAt, now);
        } catch {
            throw new ReturnPickupExceptionInvalidException('RETURN_PICKUP_EXCEPTION_TIME_INVALID', 'occurredAt is in the future or more than 30 days old. Check the device clock.');
        }

        const packages: { external_package_id: string }[] = await manager.query(
            `SELECT external_package_id FROM dispatch_packages WHERE dispatch_id = $1`, [dispatchId],
        );
        const items = exceptionItems(dto.items, packages.map((row) => row.external_package_id));

        const [reason]: ReasonRow[] = await manager.query(
            `SELECT incident_reason_id, code, criticality FROM incident_reasons WHERE code = $1 AND active = TRUE AND deleted_at IS NULL`,
            [dto.reasonCode],
        );
        if (!reason) throw new IncidentReasonNotFoundException();
        const reasonCode = contractReasonCode(reason.code);
        if (reasonCode === null) {
            throw new ReturnPickupExceptionInvalidException('RETURN_PICKUP_EXCEPTION_REASON_INVALID', `The incident reason ${reason.code} cannot be sent to Inventory: it does not fit its reason-code format.`);
        }

        for (const evidenceId of dto.evidenceIds ?? []) {
            const evidence = await this.evidences.findById(evidenceId, { manager });
            if (!evidence || evidence.dispatchId !== dispatchId || !['photo', 'signature'].includes(evidence.type) || !evidence.fileUrl?.trim()) {
                throw new ReturnPickupExceptionInvalidException('RETURN_PICKUP_EXCEPTION_EVIDENCE_INVALID', `evidenceIds must reference photos or signatures already registered for this dispatch (${evidenceId}).`);
            }
        }

        if (await this.incidents.existsById(dto.incidentId, { manager })) {
            throw new ReturnPickupExceptionConflictException('INCIDENT_ID_ALREADY_USED', 'This incidentId was already used for another incident.');
        }
        await this.incidents.create({
            id: dto.incidentId, dispatchId, incidentReasonId: reason.incident_reason_id, description: dto.description ?? null, occurredAt,
        }, { manager });

        // Read before publishing: only a version of the RMA newer than this one answers the difference.
        const rmaRecordVersion = await currentRmaRecordVersion(manager, dispatch.source_order_ref);

        const recordVersion = await this.returnPickups.publishException(manager, {
            pickupDispatchId: dispatchId,
            incidentId: dto.incidentId,
            reasonCode,
            items,
            evidenceRefs: dto.evidenceIds,
            nextStep: dto.nextStep,
            reportedAt: occurredAt,
        });
        // `publishException` answers null only for a pickup without an RMA, which was refused above.
        if (recordVersion === null) throw new ReturnPickupExceptionConflictException('RETURN_PICKUP_HAS_NO_RMA', 'The pickup has no RMA to report to.');

        await this.dispatchEvents.create({
            dispatchId,
            eventType: RETURN_PICKUP_EXCEPTION_KIND,
            detail: `Return pickup exception reported: ${reason.code}`,
            clientEventId: dto.eventId,
            actorUserId: driverId,
            actorType: 'user',
            reason: 'Driver reported that the packages or quantities do not match the RMA',
            metadata: {
                kind: RETURN_PICKUP_EXCEPTION_KIND,
                incidentId: dto.incidentId,
                reasonCode: reason.code,
                nextStep: dto.nextStep,
                recordVersion,
                rmaRecordVersion,
                items,
                evidenceIds: dto.evidenceIds ?? [],
                status: dispatch.status,
            },
            occurredAt,
        }, { manager });

        return {
            response: {
                dispatchId, incidentId: dto.incidentId, status: dispatch.status, recordVersion, nextStep: dto.nextStep, alreadyReported: false,
            } satisfies ReturnPickupExceptionResponseDto,
            incidentReported: { dispatchId, incidentId: dto.incidentId, reasonCode: reason.code, reportedAt: occurredAt.toISOString(), criticality: reason.criticality },
        };
    }
}
