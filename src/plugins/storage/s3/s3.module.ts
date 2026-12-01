import { Module } from '@nestjs/common';
import { S3StorageConfig } from './s3.config.js';
import { S3StorageAdapter } from './s3.adapter.js';
import { StoragePort } from '../storage.port.js';

@Module({
    providers: [
        S3StorageConfig,
        S3StorageAdapter,
        { provide: StoragePort, useExisting: S3StorageAdapter },
    ],
    exports: [StoragePort],
})
export class S3StorageModule {}
