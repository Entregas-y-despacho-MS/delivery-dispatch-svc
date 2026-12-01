import { ConflictException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';

export class VehicleFailureDataException extends UnprocessableEntityException {
    constructor(error: 'VEHICLE_FAILURE_DATA_INCOMPLETE' | 'VEHICLE_FAILURE_TIME_INVALID' | 'VEHICLE_FAILURE_INCIDENT_INVALID', message: string) {
        super({ error, message });
    }
}

export class VehicleFailureDuplicateException extends ConflictException {
    constructor() {
        super({ error: 'VEHICLE_FAILURE_DUPLICATE', message: 'This failure is already registered (same vehicle and instant, or same incident). Void the wrong one first.' });
    }
}

export class VehicleFailureNotFoundException extends NotFoundException {
    constructor() {
        super({ error: 'VEHICLE_FAILURE_NOT_FOUND', message: 'Vehicle failure not found.' });
    }
}

export class VehicleFailureAlreadyVoidedException extends ConflictException {
    constructor() {
        super({ error: 'VEHICLE_FAILURE_ALREADY_VOIDED', message: 'This vehicle failure was already voided.' });
    }
}
