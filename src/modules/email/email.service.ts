import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import { SMTP_TIMEOUTS } from '../../config/smtp.config';

// Single place the app actually sends email through — the newsletter
// system (NewsletterProcessor) is the first real consumer, but anything
// else that needs to send an email later (order confirmations, password
// reset emails, etc.) should go through this too rather than each standing
// up its own transport.
@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);
  private transporter: nodemailer.Transporter | null = null;

  constructor(private readonly config: ConfigService) {
    // Provider isolation: whatever goes wrong here only disables email - it must never stop the application or any
    // other provider from starting.
    try {
      const host = this.config.get<string>('smtp.host');
      if (!host) {
        this.logger.warn(
          'SMTP_HOST is not configured — email sending is disabled. Set SMTP_HOST/SMTP_PORT/SMTP_USER/SMTP_PASSWORD to enable it.',
        );
        return;
      }
      const port = this.config.get<number>('smtp.port');
      const user = this.config.get<string>('smtp.user');
      const pass = this.config.get<string>('smtp.password');
      this.transporter = nodemailer.createTransport({
        host,
        port: Number.isFinite(port) ? port : 587,
        secure: this.config.get<boolean>('smtp.secure'),
        ...SMTP_TIMEOUTS,
        ...(user || pass ? { auth: { user, pass } } : {}),
      });
    } catch (err) {
      this.transporter = null;
      this.logger.error(
        `Email transport could not be initialised (${(err as Error)?.name ?? 'error'}); email is disabled, other channels are unaffected.`,
      );
    }
  }

  isConfigured(): boolean {
    return !!this.transporter;
  }

  /**
   * P6.1: `isConfigured()` only says SMTP_HOST is set — not that the server is
   * reachable or the credentials work. This performs a real SMTP handshake
   * (no mail is sent). Returns a result instead of throwing, and never
   * includes credentials or addresses.
   */
  async verifyConnection(): Promise<{ ok: boolean; code?: string }> {
    if (!this.transporter) return { ok: false, code: 'NOT_CONFIGURED' };
    try {
      await this.transporter.verify();
      return { ok: true };
    } catch (err) {
      const e = err as { code?: string; responseCode?: number };
      return {
        ok: false,
        code:
          e?.code ?? (e?.responseCode ? `SMTP_${e.responseCode}` : 'UNKNOWN'),
      };
    }
  }

  /**
   * Sends one message. Resolves ONLY when the SMTP server accepted it for at least one recipient (acceptance is not proof
   * of inbox delivery, but it is the strongest signal SMTP gives); throws when SMTP is not configured, the connection or
   * login fails, or every recipient was rejected, so queue workers retry instead of recording a send that never happened.
   * Returns the provider message id / accepted list so callers can log exactly what was sent.
   */
  async send(params: {
    to: string;
    subject: string;
    html: string;
    text?: string;
    /** 12CE: optional attachments (an invoice PDF). Plain nodemailer attachments; existing callers pass none and are unchanged. */
    attachments?: Array<{ filename: string; content: Buffer; contentType?: string }>;
  }): Promise<{ messageId?: string; accepted: string[]; rejected: string[] }> {
    if (!this.transporter) {
      throw new Error('Email sending is not configured (missing SMTP_HOST)');
    }
    const fromAddress = this.config.get<string>('smtp.fromAddress');
    const fromName = this.config.get<string>('smtp.fromName');
    const info = await this.transporter.sendMail({
      from: `"${fromName}" <${fromAddress}>`,
      to: params.to,
      subject: params.subject,
      html: params.html,
      ...(params.text ? { text: params.text } : {}),
      ...(params.attachments?.length ? { attachments: params.attachments } : {}),
    });
    const accepted = (info?.accepted ?? []).map(String);
    const rejected = (info?.rejected ?? []).map(String);
    if (info && accepted.length === 0) {
      throw new Error(
        `SMTP server did not accept the message for any recipient (rejected: ${rejected.length})`,
      );
    }
    return { messageId: info?.messageId, accepted, rejected };
  }
}
