import { CorsOptions } from '@nestjs/common/interfaces/external/cors-options.interface';
import { CORRELATION_HEADER } from '../../modules/audit/admin-audit-events/middleware/correlation-id.middleware.js';

// Response headers a browser client may read: the correlation id lets the web app point at the exact request.
const EXPOSED_HEADERS = [CORRELATION_HEADER];

/**
 * True when the `CORS_ORIGINS` value allows this origin. A request without `Origin` (mobile app, server to
 * server, curl) is not a cross-origin browser request, so it is always allowed.
 */
export function isOriginAllowed(origin: string | undefined, allowedOrigins: string): boolean {
    if (!origin || allowedOrigins === '*') return true;
    return allowedOrigins.split(',').map(o => o.trim()).includes(origin);
}

// Accepts '*', a single origin, or a comma-separated list of origins.
export function getCorsOptions(allowedOrigins: string): CorsOptions {
    if (allowedOrigins === '*') {
        return { origin: true, methods: 'GET,HEAD,PUT,PATCH,POST,DELETE', credentials: true, exposedHeaders: EXPOSED_HEADERS };
    }

    return {
        // A rejected origin gets a normal answer without CORS headers (the browser blocks it). Passing an Error
        // here would turn it into a 500.
        origin: (origin, callback) => callback(null, isOriginAllowed(origin, allowedOrigins)),
        methods:        'GET,HEAD,PUT,PATCH,POST,DELETE',
        credentials:    true,
        exposedHeaders: EXPOSED_HEADERS,
    };
}
