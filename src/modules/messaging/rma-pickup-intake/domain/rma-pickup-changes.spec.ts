import { describe, expect, it } from 'vitest';
import { describeRmaChanges, sameChanges, type CurrentRmaPackage, type CurrentRmaPickup } from './rma-pickup-changes.js';
import type { RmaPickupRequestedData } from './rma-pickup-message.types.js';

const current: CurrentRmaPickup = {
    delivery_address: 'Av. Siempre Viva 123', delivery_reference: 'Portón azul', delivery_latitude: '-17.780000', delivery_longitude: '-63.180000',
    contact_name: 'Cliente Uno', contact_phone: '77712345', contact_email: null, return_reason: 'Producto defectuoso',
    warehouse_code: 'WH-LPZ-01', preferred_pickup_date: new Date('2026-12-01T00:00:00.000Z'),
};
const packages: CurrentRmaPackage[] = [{ external_package_id: 'PKG-1', length_cm: '30.00', width_cm: '20.00', height_cm: '15.00', gross_weight_kg: '4.500' }];
const data: RmaPickupRequestedData = {
    rmaId: 'RMA-1', recordVersion: 2, updatedAt: '2026-11-29T14:00:00Z', approvedAt: '2026-11-29T13:00:00Z', warehouseId: 'WH-LPZ-01',
    contact: { name: 'Cliente Uno', phone: '77712345' },
    pickupAddress: { line: 'Av. Siempre Viva 123', reference: 'Portón azul', location: { latitude: -17.78, longitude: -63.18 } },
    returnReason: 'Producto defectuoso', preferredPickupDate: '2026-12-01',
    packages: [{ packageId: 'PKG-1', lengthCm: 30, widthCm: 20, heightCm: 15, grossWeightKg: 4.5 }],
};

describe('describeRmaChanges (ST-308.4)', () => {
    it('a version that carries what the pickup already has changes nothing (numerics and dates compared by value)', () => {
        expect(describeRmaChanges(current, packages, data)).toEqual({});
    });

    it('the same point with more decimals than the 6 the database keeps is not a change, and going back to it is a plain no-change', () => {
        const moreDecimals = { ...data, pickupAddress: { ...data.pickupAddress, location: { latitude: -17.7800004, longitude: -63.1800003 } } };

        expect(describeRmaChanges(current, packages, moreDecimals)).toEqual({});
        expect(describeRmaChanges(current, packages, { ...data, pickupAddress: { ...data.pickupAddress, location: { latitude: -17.78001, longitude: -63.18 } } })).toHaveProperty('address');
    });

    it('a tie at the 7th decimal rounds away from zero like the database, also for the negative coordinates of Bolivia', () => {
        const stored = { ...current, delivery_latitude: -17.123457, delivery_longitude: -63.123457 };
        const tie = { ...data, pickupAddress: { ...data.pickupAddress, location: { latitude: -17.1234565, longitude: -63.1234565 } } };

        expect(describeRmaChanges(stored, packages, tie)).not.toHaveProperty('address');
    });

    it('a new address is reported with the old and the new one, and nothing else', () => {
        const changes = describeRmaChanges(current, packages, { ...data, pickupAddress: { line: 'Calle Nueva 5', location: { latitude: -17.8, longitude: -63.2 } } });

        expect(Object.keys(changes)).toEqual(['address']);
        expect(changes.address).toEqual({
            from: { line: 'Av. Siempre Viva 123', reference: 'Portón azul', latitude: -17.78, longitude: -63.18 },
            to: { line: 'Calle Nueva 5', reference: null, latitude: -17.8, longitude: -63.2 },
        });
    });

    it('each other block is detected on its own', () => {
        expect(Object.keys(describeRmaChanges(current, packages, { ...data, contact: { name: 'Cliente Dos', phone: '77700000', email: 'x@example.com' } }))).toEqual(['contact']);
        expect(describeRmaChanges(current, packages, { ...data, warehouseId: 'WH-LPZ-02' })).toEqual({ warehouse: { from: 'WH-LPZ-01', to: 'WH-LPZ-02' } });
        expect(describeRmaChanges(current, packages, { ...data, returnReason: 'Garantía' })).toEqual({ returnReason: { from: 'Producto defectuoso', to: 'Garantía' } });
        expect(describeRmaChanges(current, packages, { ...data, preferredPickupDate: '2026-12-05' })).toEqual({ preferredPickupDate: { from: '2026-12-01', to: '2026-12-05' } });
    });

    it('packages are compared by packageId and value, in any order; a different weight, a new or a removed one is a change', () => {
        const two = [...packages, { external_package_id: 'PKG-2', length_cm: 10, width_cm: 10, height_cm: 10, gross_weight_kg: 1 }];
        const sameButReordered = { ...data, packages: [{ packageId: 'PKG-2', lengthCm: 10, widthCm: 10, heightCm: 10, grossWeightKg: 1 }, data.packages![0]] };

        expect(describeRmaChanges(current, two, sameButReordered)).toEqual({});
        expect(describeRmaChanges(current, packages, { ...data, packages: [{ ...data.packages![0], grossWeightKg: 5 }] })).toHaveProperty('packages');
        expect(describeRmaChanges(current, packages, sameButReordered).packages).toMatchObject({ to: [{ packageId: 'PKG-1' }, { packageId: 'PKG-2' }] });
        expect(describeRmaChanges(current, two, data).packages).toMatchObject({ from: [{ packageId: 'PKG-1' }, { packageId: 'PKG-2' }], to: [{ packageId: 'PKG-1' }] });
    });

    it('a message without packages says nothing about them', () => {
        expect(describeRmaChanges(current, packages, { ...data, packages: undefined })).toEqual({});
    });

    it('sameChanges ignores the order of the keys (jsonb reorders them) but not the values', () => {
        expect(sameChanges({ address: { from: { a: 1, b: 2 }, to: { c: 3 } } }, { address: { to: { c: 3 }, from: { b: 2, a: 1 } } })).toBe(true);
        expect(sameChanges({ address: { from: 1, to: 2 } }, { address: { from: 1, to: 3 } })).toBe(false);
        expect(sameChanges({ packages: [{ packageId: 'A' }, { packageId: 'B' }] }, { packages: [{ packageId: 'B' }, { packageId: 'A' }] })).toBe(false);
        expect(sameChanges({}, null)).toBe(false);
    });

    it('without a current row everything is a change (nothing to compare with)', () => {
        const changes = describeRmaChanges(null, [], data);

        expect(Object.keys(changes).sort()).toEqual(['address', 'contact', 'packages', 'preferredPickupDate', 'returnReason', 'warehouse']);
    });
});
