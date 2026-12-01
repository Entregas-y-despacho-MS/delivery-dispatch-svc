import { EnvironmentEnum } from '../../shared/enums/index.js';

const MIN_SECRET_LENGTH = 32;
const LOCAL_URL = /\/\/(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/i;

/**
 * Values that are fine for local work but not for a real deployment. They are only reported, never enforced: the
 * service starts with whatever it is configured with. The messages name the variable and never include its value.
 */
export function productionWarnings(env: Record<string, string | undefined>): string[] {
    if (env.NODE_ENV !== EnvironmentEnum.PRODUCTION) return [];
    const warnings: string[] = [];

    if (!env.CORS_ORIGINS || env.CORS_ORIGINS === '*') {
        warnings.push('CORS_ORIGINS accepts any origin: list the origins of the web portal.');
    }
    const usesLocalStorage = !env.STORAGE_PROVIDER || env.STORAGE_PROVIDER === 'local';
    if (usesLocalStorage && (!env.PUBLIC_URL || LOCAL_URL.test(env.PUBLIC_URL))) {
        warnings.push('PUBLIC_URL is a local address: links to stored files will not work for clients.');
    }
    if (!env.PUBLIC_WEB_URL || LOCAL_URL.test(env.PUBLIC_WEB_URL)) {
        warnings.push('PUBLIC_WEB_URL is a local address: links sent to customers will not work.');
    }
    for (const name of ['JWT_SECRET', 'JWT_REFRESH_SECRET'] as const) {
        const secret = env[name] ?? '';
        if (secret.length < MIN_SECRET_LENGTH || secret.startsWith('your_')) {
            warnings.push(`${name} is weak or an example value: use a random secret of at least ${MIN_SECRET_LENGTH} characters.`);
        }
    }
    if (env.JWT_SECRET && env.JWT_SECRET === env.JWT_REFRESH_SECRET) {
        warnings.push('JWT_SECRET and JWT_REFRESH_SECRET are equal: use two different secrets.');
    }
    if (env.CACHE_ADAPTER === 'memory') {
        warnings.push('CACHE_ADAPTER=memory is not shared between instances and is lost on restart: use redis.');
    }
    return warnings;
}
