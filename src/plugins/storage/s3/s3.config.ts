import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/**
 * No access keys here on purpose: the AWS SDK takes credentials from the environment it runs in — on EC2, the
 * instance's IAM role. Both values are required when STORAGE_PROVIDER=s3 (see env.validation.ts).
 */
@Injectable()
export class S3StorageConfig {
    readonly bucket: string;
    readonly region: string;

    constructor(cfg: ConfigService) {
        this.bucket = cfg.get<string>('S3_BUCKET', '')!;
        this.region = cfg.get<string>('AWS_REGION', '')!;
    }
}
