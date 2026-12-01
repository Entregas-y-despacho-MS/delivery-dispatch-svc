import { Injectable, Logger } from '@nestjs/common';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { randomUUID } from 'node:crypto';
import { AccessUrlResult, StoragePort, UploadOptions, UploadResult } from '../storage.port.js';
import { S3StorageConfig } from './s3.config.js';
import { StorageUploadException } from '../exceptions/index.js';
import { EXTENSION_BY_MIME, STORED_NAME } from '../stored-name.js';

// AWS does not sign a URL for longer than 7 days.
const MAX_SIGNED_URL_SECONDS = 604_800;

/**
 * Files live in a private bucket: the stored URL does not open by itself and is only read through a presigned URL.
 * The object key is the file name alone, the same name the local adapter uses, so files already saved on disk keep
 * working after being copied to the bucket as they are.
 */
@Injectable()
export class S3StorageAdapter extends StoragePort {
    private readonly logger = new Logger(S3StorageAdapter.name);
    private readonly client: S3Client;

    constructor(private readonly config: S3StorageConfig) {
        super();
        this.client = new S3Client({ region: config.region });
    }

    async upload(options: UploadOptions): Promise<UploadResult> {
        // The extension comes from the (checked) content type, never from the client's filename.
        const extension = options.mimeType ? EXTENSION_BY_MIME[options.mimeType] : undefined;
        const key       = extension ? `${randomUUID()}.${extension}` : randomUUID();

        try {
            await this.client.send(new PutObjectCommand({
                Bucket:      this.config.bucket,
                Key:         key,
                Body:        options.buffer,
                ContentType: extension ? options.mimeType : 'application/octet-stream',
            }));
        } catch (err) {
            this.logger.error(`S3 upload failed: ${err.message}`, err.stack);
            throw new StorageUploadException(err.message);
        }

        return { url: `https://${this.config.bucket}.s3.${this.config.region}.amazonaws.com/${key}` };
    }

    async getAccessUrl(storedUrl: string, ttlSeconds: number): Promise<AccessUrlResult> {
        // Only names this service generates are ever signed: a stored value cannot point at another object.
        const key = storedUrl.split('?')[0].split('/').pop() ?? '';
        if (!STORED_NAME.test(key)) throw new StorageUploadException('Unrecognized stored file URL.');

        const expiresIn = Math.min(ttlSeconds, MAX_SIGNED_URL_SECONDS);
        const expiresAt = new Date(Date.now() + expiresIn * 1000);
        const url = await getSignedUrl(
            this.client,
            new GetObjectCommand({ Bucket: this.config.bucket, Key: key }),
            { expiresIn },
        );

        return { url, expiresAt };
    }
}
