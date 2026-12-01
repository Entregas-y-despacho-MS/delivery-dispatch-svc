import 'dotenv/config';

import { types } from 'pg';
import helmet from 'helmet';
import { NestFactory } from '@nestjs/core';
import { Logger, ValidationPipe } from '@nestjs/common';
import { AppModule } from './app.module.js';
import { AppConfig } from './config/services/app.config.js';
import { getEnvSettings } from './config/helpers/environment.js';
import { getCorsOptions } from './config/helpers/cors.js';
import { setupSwagger } from './config/helpers/swagger.js';
import { logServerStatus } from './config/helpers/logger.js';
import { productionWarnings } from './config/helpers/production-warnings.js';
import { HttpExceptionFilter } from './shared/filters/index.js';
import { JwtConfig } from './app/auth/config/jwt.config.js';
import { DatabaseConfig } from './database/config/database.config.js';

async function bootstrap() {
    const { logger, swagger } = getEnvSettings(process.env.NODE_ENV);

    // BigInt / bigserial (OID 20) arrives as string from pg — cast for auto-increment IDs.
    types.setTypeParser(20, Number);

    const app = await NestFactory.create(AppModule, { logger });
    const cfg = app.get(AppConfig);

    // Swagger UI relies on inline scripts/styles that helmet's default Content-Security-Policy blocks;
    // it's only ever enabled outside production (see getEnvSettings), so the CSP is skipped there and
    // kept at its full default everywhere Swagger is off, production included.
    //
    // crossOriginResourcePolicy defaults to 'same-origin', which would make the browser block an
    // <img>/<iframe> on the web portal (a different origin) pointing at a PDF or an uploaded evidence
    // file served here; CORS (enableCors below) already governs cross-origin fetch()/XHR separately.
    app.use(helmet({
        contentSecurityPolicy:   swagger ? false : undefined,
        crossOriginResourcePolicy: { policy: 'cross-origin' },
    }));

    app.setGlobalPrefix(cfg.apiPrefix);

    // Behind a reverse proxy the client address comes from X-Forwarded-For; without this every client shares the proxy's IP.
    if (cfg.trustProxy !== false) app.getHttpAdapter().getInstance().set('trust proxy', cfg.trustProxy);

    if (swagger) {
        setupSwagger(app, {
            title:       'delivery-dispatch-svc',
            description: [
                'Delivery / dispatch microservice of the ERP.',
                '',
                '**Authenticating.** `POST /auth/login` returns an access token (15 min) and a refresh token (7 days). Click **Authorize** and paste the access token; renew it with `POST /auth/refresh`. The token is checked against the database on every request: a deactivated or deleted user, a changed role or a changed password takes effect immediately (401 `INVALID_TOKEN`).',
                '',
                '**Must change password.** When login answers `mustChangePassword: true`, every endpoint except `PATCH /auth/change-password` and `POST /auth/logout` answers 403 `PASSWORD_CHANGE_REQUIRED` until the password is changed.',
                '',
                '**Errors.** Every error is `{ statusCode, error, message, path, timestamp }`. `error` is a stable code (`SERVICE_LEVEL_IN_USE`, ...) you can branch on; validation errors (400) have `error: "Bad Request"` and `message` as a list, one entry per invalid field.',
                '',
                '**Common statuses.** 401 missing/invalid token · 403 the role cannot do this · 404 not found · 409 conflict (duplicate name/code, or in use) · 429 rate limit (stricter on `change-password` and the 2FA endpoints).',
                '',
                '**Realtime (WebSocket) — not part of this REST document, connect separately.** OpenAPI/Swagger only describes HTTP; this section is the reference for it.',
                '',
                '- **Connect to** `{server}/{WEBSOCKET_NAMESPACE}` (Socket.IO, default namespace `app` — e.g. `wss://.../app`), sending the same access token used here: `auth: { token }` in the handshake, or an `Authorization: Bearer` header. No valid token → disconnected immediately.',
                '- **`dispatch.location.updated`** — pushed live whenever `POST /tracking/locations` saves a new position (RF-U11). Payload: `{ dispatchId, latitude, longitude, recordedAt }` — same shape as one entry of that endpoint\'s request body. Only received by connections whose role is `admin`, `coordinator`, `supervisor` or `root` (auto-joined to the `dispatch-board` room on connect) — a `driver` connection would never receive it. There is no other channel yet; a new one is documented here when it exists.',
                '- The driver\'s app never connects to this socket to report its own position — that is always the plain REST endpoint above (`POST /tracking/locations`), so it works the same online or replaying a buffered offline batch.',
            ].join('\n'),
            version:     '1.0',
            path:        'api/docs',
        });
    }

    app.enableCors(getCorsOptions(cfg.corsOrigins));

    app.useGlobalPipes(new ValidationPipe({
        transform:            true,
        whitelist:            true,
        forbidNonWhitelisted: true,
        transformOptions:     { enableImplicitConversion: false },
    }));

    app.useGlobalFilters(new HttpExceptionFilter());

    // Without this, SIGTERM (docker stop, a redeploy) kills the process and no onModuleDestroy runs: the outbox
    // publisher, the scheduler, Pub/Sub, Redis, the database pool and the PDF browser are never closed.
    app.enableShutdownHooks();

    const configLogger = new Logger('Configuration');
    for (const warning of productionWarnings(process.env)) configLogger.warn(warning);

    await app.listen(cfg.port);

    const jwtCfg = app.get(JwtConfig,      { strict: false });
    const dbCfg  = app.get(DatabaseConfig, { strict: false });

    logServerStatus(cfg, 'delivery-dispatch-svc', {
        swagger:   swagger,
        docsPath:  'api/docs',
        cors:      cfg.corsOrigins,
        logLevels: logger,
        jwtActive: jwtCfg.isActive,
        dbLogs:    dbCfg.logging,
        database:  `${dbCfg.host}:${dbCfg.port}/${dbCfg.database}`,
    });
}
bootstrap();
