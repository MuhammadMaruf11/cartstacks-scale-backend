import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { cleanEnv, readSmtpEnv } from '../../config/smtp.config';
import { EmailDeliveryOrchestrator } from './email-delivery';
import { SmtpEmailProvider } from './email-provider';

/**
 * Newsletter / marketing email delivery. (Transactional mail keeps using EmailService unchanged, so a marketing
 * problem can never block an order confirmation and vice versa.)
 *
 * Configuration (all optional; the defaults reproduce the previous single-SMTP behaviour exactly):
 *   EMAIL_PROVIDER_ORDER     comma list of profiles in priority order. Known ids: "smtp" (SMTP_*), "smtp2" (SMTP2_*).
 *                            Default "smtp".
 *   EMAIL_FALLBACK_ENABLED   "true" to let the next profile try after a SAFE failure (auth refused / provably not
 *                            accepted). Default off. Never applied after an unknown outcome.
 */
const PROFILES: Record<string, string> = { smtp: 'SMTP', smtp2: 'SMTP2' };

@Injectable()
export class EmailDeliveryService
  extends EmailDeliveryOrchestrator
  implements OnModuleDestroy
{
  private static readonly logger = new Logger('EmailDeliveryService');

  constructor(config: ConfigService) {
    const read = (k: string) => config.get<string>(k) ?? process.env[k];
    const order = (cleanEnv(read('EMAIL_PROVIDER_ORDER')) ?? 'smtp')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter((s, i, a) => s && a.indexOf(s) === i);
    const providers = order.flatMap((id) => {
      const prefix = PROFILES[id];
      if (!prefix) {
        EmailDeliveryService.logger.warn(
          `EMAIL_PROVIDER_ORDER lists unknown provider "${id}" (known: ${Object.keys(PROFILES).join(', ')}); ignored`,
        );
        return [];
      }
      try {
        return [new SmtpEmailProvider(id, readSmtpEnv(read, prefix), prefix)];
      } catch {
        // provider isolation: a broken profile never stops the others or the application
        EmailDeliveryService.logger.error(`Email provider "${id}" could not be initialised; skipped`);
        return [];
      }
    });
    const fallback = /^(true|1|yes|on)$/i.test(
      cleanEnv(read('EMAIL_FALLBACK_ENABLED')) ?? '',
    );
    super(providers, fallback);
  }

  onModuleDestroy() {
    this.close();
  }
}
