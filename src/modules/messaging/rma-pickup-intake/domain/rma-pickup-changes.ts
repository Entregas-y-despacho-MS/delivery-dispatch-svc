import type { RmaPickupRequestedData } from './rma-pickup-message.types.js';

/** The blocks of a pickup that Inventory owns and that a new version of the RMA can change. */
export type RmaChangedBlock = 'address' | 'contact' | 'warehouse' | 'returnReason' | 'preferredPickupDate' | 'packages';

export interface RmaBlockChange {
    /** What the pickup has now. */
    from: unknown;
    /** What the new version of the RMA asks for. */
    to: unknown;
}

export type RmaChanges = Partial<Record<RmaChangedBlock, RmaBlockChange>>;

/** The columns of the pickup that the blocks are compared against. Numerics come from the driver as strings. */
export interface CurrentRmaPickup {
    delivery_address: string | null;
    delivery_reference: string | null;
    delivery_latitude: number | string | null;
    delivery_longitude: number | string | null;
    contact_name: string | null;
    contact_phone: string | null;
    contact_email: string | null;
    return_reason: string | null;
    warehouse_code: string | null;
    preferred_pickup_date: Date | string | null;
}

export interface CurrentRmaPackage {
    external_package_id: string;
    length_cm: number | string;
    width_cm: number | string;
    height_cm: number | string;
    gross_weight_kg: number | string;
}

const num = (value: number | string | null | undefined): number | null => (value === null || value === undefined ? null : Number(value));
/** The database keeps coordinates with 6 decimals (`NUMERIC(9,6)`): the same point with more decimals is not a change. */
const coordinate = (value: number | string | null | undefined): number | null => {
    const parsed = num(value);
    // Ties round away from zero, as PostgreSQL does (Bolivia has negative coordinates: Math.round alone rounds -x.5 towards zero).
    return parsed === null ? null : (Math.sign(parsed) * Math.round(Math.abs(parsed) * 1e6)) / 1e6;
};
const text = (value: string | null | undefined): string | null => (value === undefined || value === null || value === '' ? null : value);
const day = (value: Date | string | null | undefined): string | null => (value === null || value === undefined ? null : new Date(value).toISOString().slice(0, 10));
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** The same JSON with its keys in order, at every level: PostgreSQL's `jsonb` does not keep the order a value was written in. */
function canonical(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonical);
    if (value !== null && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, inner]) => [key, canonical(inner)]));
    }
    return value;
}

/** Whether two sets of changes ask for the same thing, whatever the order of their keys. */
export function sameChanges(a: unknown, b: unknown): boolean {
    return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

/**
 * What a newer version of an RMA would change on its pickup, block by block, with the value the pickup has and the one it asks for.
 * It is what the coordinator needs when the stop is already planned or on its way and the change cannot be applied by itself
 * (ST-308.4): without it the new address, contact or packages would be lost. Blocks that are equal are left out, so an empty answer
 * means the version changes nothing. `packages` is compared only when the message carries them, and by `packageId`.
 */
export function describeRmaChanges(current: CurrentRmaPickup | null, currentPackages: readonly CurrentRmaPackage[], data: RmaPickupRequestedData): RmaChanges {
    const proposed = {
        address: {
            line: data.pickupAddress.line,
            reference: text(data.pickupAddress.reference),
            latitude: coordinate(data.pickupAddress.location?.latitude),
            longitude: coordinate(data.pickupAddress.location?.longitude),
        },
        contact: { name: data.contact.name, phone: data.contact.phone, email: text(data.contact.email) },
        warehouse: data.warehouseId,
        returnReason: data.returnReason,
        preferredPickupDate: day(data.preferredPickupDate),
    };
    const now = {
        address: {
            line: text(current?.delivery_address),
            reference: text(current?.delivery_reference),
            latitude: coordinate(current?.delivery_latitude),
            longitude: coordinate(current?.delivery_longitude),
        },
        contact: { name: text(current?.contact_name), phone: text(current?.contact_phone), email: text(current?.contact_email) },
        warehouse: current?.warehouse_code ?? null,
        returnReason: text(current?.return_reason),
        preferredPickupDate: day(current?.preferred_pickup_date),
    };

    const changes: RmaChanges = {};
    for (const block of ['address', 'contact', 'warehouse', 'returnReason', 'preferredPickupDate'] as const) {
        if (!same(now[block], proposed[block])) changes[block] = { from: now[block], to: proposed[block] };
    }
    if (data.packages !== undefined) {
        const byId = <T extends { packageId: string }>(list: T[]) => [...list].sort((a, b) => a.packageId.localeCompare(b.packageId));
        const from = byId(currentPackages.map((pkg) => ({
            packageId: pkg.external_package_id, lengthCm: Number(pkg.length_cm), widthCm: Number(pkg.width_cm), heightCm: Number(pkg.height_cm), grossWeightKg: Number(pkg.gross_weight_kg),
        })));
        const to = byId(data.packages.map((pkg) => ({ packageId: pkg.packageId, lengthCm: pkg.lengthCm, widthCm: pkg.widthCm, heightCm: pkg.heightCm, grossWeightKg: pkg.grossWeightKg })));
        if (!same(from, to)) changes.packages = { from, to };
    }
    return changes;
}
