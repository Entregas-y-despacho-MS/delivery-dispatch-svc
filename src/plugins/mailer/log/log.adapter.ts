import { Injectable, Logger } from '@nestjs/common';
import { MailDeliveryResult, MailerPort, MailOptions } from '../mailer.port.js';
import { LogMailerConfig } from './log.config.js';

/** `ana.perez@example.com` -> `a***@example.com`: production logs must not keep customer addresses. */
function maskEmail(email: string): string {
    const at = email.lastIndexOf('@');
    return at < 1 ? '***' : `${email[0]}***${email.slice(at)}`;
}

@Injectable()
export class LogMailerAdapter extends MailerPort {
    private readonly logger = new Logger(LogMailerAdapter.name);

    constructor(
        private readonly config: LogMailerConfig,
    ) {
        super();
    }

    async send(options: MailOptions): Promise<MailDeliveryResult> {
        const recipients = (Array.isArray(options.to) ? options.to : [options.to]).map((email) => email.trim());
        const bounced = recipients.some((email) => email.toLowerCase() === this.config.bounceEmail);
        const result: MailDeliveryResult = { status: bounced ? 'bounced' : 'sent' };
        this.logger.log(JSON.stringify({
            event: 'mailer.delivery_attempt',
            recipients: process.env.NODE_ENV === 'production' ? recipients.map(maskEmail) : recipients,
            template: options.template ?? null,
            result: result.status,
        }));
        return result;
    }
}
