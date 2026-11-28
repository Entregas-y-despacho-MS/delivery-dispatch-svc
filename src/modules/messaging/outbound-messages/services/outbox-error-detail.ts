/** Length of `outbound_messages.last_error` (VARCHAR(500)). */
export const OUTBOX_LAST_ERROR_MAX_LENGTH = 500;

const UNKNOWN_ERROR = 'Unknown error.';

/** C0 controls (NUL included) and DEL. */
function isControlCharacter(char: string): boolean {
    const code = char.charCodeAt(0);
    return code < 32 || code === 127;
}

/**
 * What the outbox keeps of a failed publish attempt (`last_error`), so a message that gave up is observable without
 * reading the logs. It is the first line of the error text only: never a stack. The payload is never passed in (the
 * publisher builds the text from the error of the broker), but the function cannot vouch for what an adapter writes. Control
 * characters (including NUL, which PostgreSQL cannot store) become spaces, and the text is cut to fit the column.
 */
export function safeErrorDetail(detail: string): string {
    const firstLine = detail.split(/\r?\n/, 1)[0] ?? '';
    const text = Array.from(firstLine, (char) => (isControlCharacter(char) ? ' ' : char))
        .join('')
        .replace(/\s+/g, ' ')
        .trim();
    if (text.length === 0) return UNKNOWN_ERROR;
    return text.length > OUTBOX_LAST_ERROR_MAX_LENGTH ? `${text.slice(0, OUTBOX_LAST_ERROR_MAX_LENGTH - 1)}…` : text;
}
