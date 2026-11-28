#!/usr/bin/env node
// One availability probe of a deployed backend: asks readiness (and liveness when that fails), classifies the answer
// and appends one JSON line. Run it periodically from a machine that is NOT the one being measured.
//
// UPTIME_BASE_URL     required, e.g. https://host/api
// UPTIME_OUTPUT       file to append to (default: uptime-samples.jsonl)
// UPTIME_READY_PATH   default /health/ready
// UPTIME_LIVE_PATH    default /health/live
// UPTIME_TIMEOUT_MS   default 10000
// UPTIME_CONTROL_URL  unrelated address that tells whether the monitor itself has network
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { classify } from './lib.mjs';

/** The URL is stored with every sample, so it must not be able to carry a secret. */
export function safeBaseUrl(value) {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('UPTIME_BASE_URL must be http or https');
    if (url.username || url.password || url.search || url.hash) {
        throw new Error('UPTIME_BASE_URL must not carry credentials, a query or a fragment');
    }
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

async function ask(url, timeoutMs) {
    try {
        const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
        let body = null;
        try {
            body = await response.json();
        } catch {
            // A proxy error page is not JSON: the HTTP status is enough.
        }
        return { httpStatus: response.status, body };
    } catch (error) {
        // Only a short code: error messages can carry addresses or details that do not belong in the evidence.
        const code = error?.name === 'TimeoutError' ? 'timeout' : (error?.cause?.code ?? 'network_error');
        return { failure: String(code) };
    }
}

export async function probe({ baseUrl, readyPath = '/health/ready', livePath = '/health/live', timeoutMs = 10_000, controlUrl = 'https://www.gstatic.com/generate_204', now = () => new Date() }) {
    const base = safeBaseUrl(baseUrl);
    const startedAt = now();
    const ready = await ask(`${base}${readyPath}`, timeoutMs);
    const durationMs = Math.max(0, now().getTime() - startedAt.getTime());
    const healthy = ready.httpStatus === 200 && ready.body?.status === 'ok';
    const live = healthy ? undefined : await ask(`${base}${livePath}`, timeoutMs);
    const internet = ready.failure === undefined ? undefined : (await ask(controlUrl, timeoutMs)).failure === undefined;
    return {
        at: startedAt.toISOString(),
        ...classify({ ready, live, internet }),
        readyStatus: ready.httpStatus ?? ready.failure,
        liveStatus: live === undefined ? null : (live.httpStatus ?? live.failure),
        durationMs,
        target: `${base}${readyPath}`,
    };
}

async function main() {
    const env = process.env;
    if (!env.UPTIME_BASE_URL) throw new Error('UPTIME_BASE_URL is required');
    const timeoutMs = Number(env.UPTIME_TIMEOUT_MS || 10_000);
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new Error('UPTIME_TIMEOUT_MS must be a positive integer');
    const sample = await probe({
        baseUrl: env.UPTIME_BASE_URL,
        readyPath: env.UPTIME_READY_PATH || undefined,
        livePath: env.UPTIME_LIVE_PATH || undefined,
        controlUrl: env.UPTIME_CONTROL_URL || undefined,
        timeoutMs,
    });
    const output = env.UPTIME_OUTPUT || 'uptime-samples.jsonl';
    mkdirSync(dirname(output), { recursive: true });
    appendFileSync(output, `${JSON.stringify(sample)}\n`);
    process.stdout.write(`${JSON.stringify(sample)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((error) => {
        process.stderr.write(`${error.message}\n`);
        process.exit(1);
    });
}
