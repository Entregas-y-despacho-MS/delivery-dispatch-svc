/**
 * gRPC status codes with which the broker refuses a publish for a reason that waiting will not fix: the request is malformed
 * (`INVALID_ARGUMENT`), the topic does not exist (`NOT_FOUND`), the service account may not publish (`PERMISSION_DENIED`,
 * `UNAUTHENTICATED`), the topic is in a state that does not admit it (`FAILED_PRECONDITION`) or the method is not there
 * (`UNIMPLEMENTED`). Retrying any of them for hours only delays the alert; they need a person (create the topic, grant the role)
 * and, once fixed, the message is requeued.
 */
const PERMANENT_GRPC_CODES: ReadonlySet<number> = new Set([
    3, // INVALID_ARGUMENT
    5, // NOT_FOUND
    7, // PERMISSION_DENIED
    9, // FAILED_PRECONDITION
    12, // UNIMPLEMENTED
    16, // UNAUTHENTICATED
]);

/**
 * Whether a failed publish will never succeed as it is. The broker adapters reject with the error of the client library, whose
 * numeric `code` is the gRPC status; anything else (a network failure, a timeout, `UNAVAILABLE`, `DEADLINE_EXCEEDED`,
 * `RESOURCE_EXHAUSTED`, an error without a code, a code that is a string) is transient and keeps the retries.
 */
export function isPermanentPublishError(error: unknown): boolean {
    const code = numericCode(error) ?? numericCode((error as { cause?: unknown } | null | undefined)?.cause);
    return code !== undefined && PERMANENT_GRPC_CODES.has(code);
}

function numericCode(error: unknown): number | undefined {
    if (typeof error !== 'object' || error === null) return undefined;
    const code = (error as { code?: unknown }).code;
    // Only a number can be a gRPC status; a fractional or NaN one is not in the set, so it is not permanent either.
    return typeof code === 'number' ? code : undefined;
}
