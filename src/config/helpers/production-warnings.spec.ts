import { describe, expect, it } from 'vitest';
import { productionWarnings } from './production-warnings.js';

const safe = {
    NODE_ENV:           'production',
    CORS_ORIGINS:       'https://web.example.com',
    PUBLIC_URL:         'https://api.example.com',
    PUBLIC_WEB_URL:     'https://web.example.com',
    JWT_SECRET:         'a'.repeat(32),
    JWT_REFRESH_SECRET: 'b'.repeat(32),
    CACHE_ADAPTER:      'redis',
};

describe('productionWarnings', () => {
    it('says nothing about a safe configuration', () => {
        expect(productionWarnings(safe)).toEqual([]);
    });

    it('says nothing outside production', () => {
        expect(productionWarnings({ NODE_ENV: 'development', CORS_ORIGINS: '*', JWT_SECRET: 'x' })).toEqual([]);
    });

    it.each([
        ['CORS_ORIGINS', '*'],
        ['PUBLIC_URL', 'http://localhost:3000'],
        ['PUBLIC_WEB_URL', 'http://127.0.0.1:5173'],
        ['JWT_SECRET', 'short-secret'],
        ['JWT_REFRESH_SECRET', 'your_refresh_secret_here_with_enough_length'],
        ['CACHE_ADAPTER', 'memory'],
    ])('reports %s without printing its value', (name, value) => {
        const warnings = productionWarnings({ ...safe, [name]: value });
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain(name);
        if (name.startsWith('JWT')) expect(warnings[0]).not.toContain(value);
    });

    it('reports two equal secrets', () => {
        expect(productionWarnings({ ...safe, JWT_REFRESH_SECRET: safe.JWT_SECRET })).toHaveLength(1);
    });

    it('does not require PUBLIC_URL with a remote storage provider', () => {
        expect(productionWarnings({ ...safe, STORAGE_PROVIDER: 'cloudinary', PUBLIC_URL: undefined })).toEqual([]);
    });
});
