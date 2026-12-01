import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { S3StorageAdapter } from './s3.adapter.js';
import type { S3StorageConfig } from './s3.config.js';
import { StorageUploadException } from '../exceptions/index.js';

const NAME = '0b1f6c9e-3a52-4c7e-9d1a-5b7a2f8c1e44.jpg';
const BASE = 'https://evidence-test.s3.sa-east-1.amazonaws.com';

describe('S3StorageAdapter', () => {
    let adapter: S3StorageAdapter;

    beforeEach(() => {
        // Made-up credentials: presigning is computed locally and no request leaves the process.
        vi.stubEnv('AWS_ACCESS_KEY_ID', 'test-key-id');
        vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'test-secret');
        adapter = new S3StorageAdapter({ bucket: 'evidence-test', region: 'sa-east-1' } as S3StorageConfig);
    });
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
    });

    const spySend = () => vi.spyOn(S3Client.prototype, 'send').mockResolvedValue({} as never);
    const sentInput = (send: ReturnType<typeof spySend>) => (send.mock.calls[0][0] as unknown as PutObjectCommand).input;

    it('stores the file under a generated name, with the extension of its content type and not of the client filename', async () => {
        const send = spySend();

        const { url } = await adapter.upload({ buffer: Buffer.from('photo'), filename: 'x.html', mimeType: 'image/png' });

        const input = sentInput(send);
        expect(input.Bucket).toBe('evidence-test');
        expect(input.Key).toMatch(/^[0-9a-f-]{36}\.png$/);
        expect(input.ContentType).toBe('image/png');
        expect(input.ACL).toBeUndefined();
        expect(url).toBe(`${BASE}/${input.Key}`);
    });

    it('never publishes an unknown content type as such', async () => {
        const send = spySend();

        await adapter.upload({ buffer: Buffer.from('x'), filename: 'a', mimeType: 'text/html' });

        expect(sentInput(send).Key).toMatch(/^[0-9a-f-]{36}$/);
        expect(sentInput(send).ContentType).toBe('application/octet-stream');
    });

    it('answers STORAGE_UPLOAD_FAILED when S3 rejects the upload', async () => {
        vi.spyOn(S3Client.prototype, 'send').mockRejectedValue(new Error('AccessDenied') as never);

        await expect(adapter.upload({ buffer: Buffer.from('x'), filename: 'a', mimeType: 'image/png' }))
            .rejects.toBeInstanceOf(StorageUploadException);
    });

    it('signs a read URL that expires with the requested TTL', async () => {
        const before = Date.now();

        const { url, expiresAt } = await adapter.getAccessUrl(`${BASE}/${NAME}`, 300);

        const signed = new URL(url);
        expect(signed.host).toBe('evidence-test.s3.sa-east-1.amazonaws.com');
        expect(signed.pathname).toBe(`/${NAME}`);
        expect(signed.searchParams.get('X-Amz-Expires')).toBe('300');
        expect(signed.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
        expect(expiresAt.getTime() - before).toBeGreaterThanOrEqual(300_000);
        expect(expiresAt.getTime() - before).toBeLessThan(305_000);
    });

    it('reads files saved earlier by the local adapter, by their name', async () => {
        const { url } = await adapter.getAccessUrl(`https://api.test/uploads/${NAME}`, 300);

        expect(new URL(url).pathname).toBe(`/${NAME}`);
    });

    it('caps the TTL at the maximum AWS accepts', async () => {
        const { url } = await adapter.getAccessUrl(`${BASE}/${NAME}`, 9_999_999);

        expect(new URL(url).searchParams.get('X-Amz-Expires')).toBe('604800');
    });

    it('refuses to sign a name it did not generate', async () => {
        await expect(adapter.getAccessUrl(`${BASE}/backups/database.dump`, 300))
            .rejects.toBeInstanceOf(StorageUploadException);
    });
});
