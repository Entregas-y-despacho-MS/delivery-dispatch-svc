/** Only a mechanical breakdown is a failure for the indicator; the other two are kept and left out. */
export enum VehicleFailureClassification {
    MECHANICAL_BREAKDOWN = 'mechanical_breakdown',
    ACCIDENT             = 'accident',
    ROUTINE_MAINTENANCE  = 'routine_maintenance',
}
