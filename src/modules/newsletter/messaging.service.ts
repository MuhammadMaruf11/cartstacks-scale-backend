/* eslint-disable @typescript-eslint/no-unsafe-assignment */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/* eslint-disable @typescript-eslint/restrict-template-expressions */
import { appendUnsubscribeFooter, htmlToEmailText, htmlToPlainText, sanitizeEmailHtml } from './email-html.util';
import { Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EmailService } from '../email/email.service';
import { EmailDeliveryService } from '../email/email-delivery.service';
import { EmailDeliveryOrchestrator } from '../email/email-delivery';
import { classifySmtpError, type DeliveryResult, type EmailProviderAdapter } from '../email/email-provider';
import { NewsletterChannel } from '@prisma/client';
import { cleanEnv } from '../../config/smtp.config';
import { describeEmail, describeSms, describeWhatsApp, type ProviderStatus } from './provider-status';

const WA_API = 'https://graph.facebook.com/v20.0';
const TEST_TIMEOUT_MS = 10_000;

export type ProviderTestState = 'CONNECTED' | 'CONNECTION_FAILED' | 'NOT_CONFIGURED' | 'INVALID' | 'UNTESTABLE';
export interface ProviderTestResult {
  channel: NewsletterChannel;
  state: ProviderTestState;
  /** short machine code (HTTP status / error class) - never a secret */
  code?: string;
  message: string;
}

/** The provider REJECTED the message for a reason retrying cannot fix (bad number, bad address, 4xx). */
export class PermanentSendError extends Error {}
/**
 * We cannot tell whether the provider accepted the message (timeout, connection reset after the request
 * was sent, HTTP 5xx). Retrying could send it twice, so the dispatcher never does it automatically.
 */
export class UnknownOutcomeError extends Error {}
/**
 * The message was definitely NOT accepted (could not connect, rate limited, provider said "try later"). A plain Error
 * subclass, so existing `instanceof` checks and callers behave exactly as before; senders that must never risk a
 * duplicate (abandoned-cart recovery) retry ONLY this and ProviderAuthError and treat every other error as unknown.
 */
export class TemporarySendError extends Error {}
/**
 * The email provider refused OUR credentials. Nothing was accepted, and it is not the recipient's fault, so it is
 * retried with a longer back-off and a clear reason (fix SMTP_USER/SMTP_PASSWORD) instead of being counted as a bad address.
 */
export class ProviderAuthError extends Error {}

export interface UnsubscribeSendOptions {
  pageUrl: string;
  oneClickUrl: string | null;
  footerAddress?: string;
}

/** Adapts a plain EmailService (the pre-existing single-SMTP sender) to the provider contract. */
class LegacyEmailAdapter implements EmailProviderAdapter {
  readonly id = 'smtp';
  constructor(private readonly email: EmailService) {}
  isConfigured() { return this.email.isConfigured(); }
  configProblems() { return []; }
  verify() { return this.email.verifyConnection ? this.email.verifyConnection() : Promise.resolve({ ok: true }); }
  async send(m: Parameters<EmailProviderAdapter['send']>[0]): Promise<DeliveryResult> {
    try {
      await this.email.send({ to: m.to, subject: m.subject, html: m.html, ...(m.text ? { text: m.text } : {}), ...(m.headers ? { headers: m.headers } : {}) } as never);
      return { provider: 'smtp', outcome: 'ACCEPTED', notAccepted: false };
    } catch (err) {
      return classifySmtpError(err, 'smtp');
    }
  }
  close() { /* the EmailService owns its transport */ }
}

export interface SendResult {
  /** id the provider returned when it ACCEPTED the message (acceptance != delivery) */
  providerMessageId?: string;
}

// One place that talks to the three providers. Nothing is faked: when a provider is not configured
// `isConfigured()` is false and send() throws a clear error, so the recipient is recorded as failed
// with that reason instead of pretending to be sent.
//
// Environment (all optional until the channel is used):
//  EMAIL     SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASSWORD, SMTP_FROM_ADDRESS (existing)
//  WHATSAPP  WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_ACCESS_TOKEN  (Meta WhatsApp Cloud API)
//            WHATSAPP_TEMPLATE_NAME [+ WHATSAPP_TEMPLATE_LANG, default "en"]  — business-initiated
//            messages outside the 24 h window MUST use an approved template whose body has ONE {{1}}
//            variable (the campaign text). Without a template name, a plain text message is sent,
//            which WhatsApp only delivers inside an open customer conversation.
//  SMS       SMS_PROVIDER=twilio:  TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, SMS_SENDER (number or sender id)
//            SMS_PROVIDER=http:    SMS_API_URL (GET, placeholders {to} {message} {sender}), SMS_SENDER,
//                                  optional SMS_API_KEY sent as "Authorization: Bearer <key>";
//                                  a 2xx response is "accepted".
@Injectable()
export class MessagingService implements OnModuleInit {
  private readonly logger = new Logger(MessagingService.name);

  private readonly delivery: EmailDeliveryOrchestrator;

  constructor(
    private readonly email: EmailService,
    private readonly config: ConfigService,
    @Optional() delivery?: EmailDeliveryService,
  ) {
    // production: the multi-provider delivery service. Without it (unit tests) the plain EmailService is wrapped.
    this.delivery = delivery ?? new EmailDeliveryOrchestrator([new LegacyEmailAdapter(email)], false);
  }

  private env(k: string): string | undefined {
    return cleanEnv(this.config.get<string>(k) ?? process.env[k]);
  }

  private readonly reader = (k: string) => this.config.get<string>(k) ?? process.env[k];

  /** Name-only diagnostics, evaluated per provider and never throwing. */
  status(channel: NewsletterChannel): ProviderStatus {
    try {
      return channel === 'EMAIL' ? this.emailStatus() : channel === 'WHATSAPP' ? describeWhatsApp(this.reader) : describeSms(this.reader);
    } catch {
      return { channel, state: 'INVALID', missing: [], problems: ['The configuration could not be read'], warnings: [], message: `${channel} configuration could not be read` };
    }
  }

  /** The primary SMTP diagnostics (unchanged) plus the health of every listed provider; configured when ANY one works. */
  private emailStatus(): ProviderStatus {
    const base = describeEmail(this.reader);
    const providers = this.delivery.health();
    const secondaryReady = providers.filter((h) => h.configured && h.id !== 'smtp');
    if (base.state !== 'CONFIGURED' && secondaryReady.length) {
      return { ...base, state: 'CONFIGURED', message: `Email is configured via ${secondaryReady.map((h) => h.id).join(', ')}; the primary SMTP settings need attention: ${base.message}`, providers };
    }
    return { ...base, providers };
  }

  allStatuses(): Record<NewsletterChannel, ProviderStatus> {
    return { EMAIL: this.status('EMAIL'), WHATSAPP: this.status('WHATSAPP'), SMS: this.status('SMS') };
  }

  // One line at boot (variable NAMES only) so a deployment log immediately shows which provider lacks what.
  onModuleInit() {
    try {
      for (const st of Object.values(this.allStatuses())) {
        const detail = st.state === 'CONFIGURED' ? '' : st.missing.length ? ` (missing ${st.missing.join(', ')})` : ` (${st.problems.join('; ')})`;
        this.logger.log(`Newsletter provider ${st.channel}: ${st.state}${detail}`);
      }
    } catch {
      /* diagnostics must never affect startup */
    }
  }

  /** Each channel is judged on its own settings only; an exception in one check means "not configured" for that channel alone. */
  isConfigured(channel: NewsletterChannel): boolean {
    try {
      if (this.status(channel).state !== 'CONFIGURED') return false;
      return channel === 'EMAIL' ? this.delivery.isConfigured() : true;
    } catch (e) {
      this.logger.warn(`Provider check for ${channel} failed (${(e as Error)?.name ?? 'error'}); treating ${channel} as not configured`);
      return false;
    }
  }

  notConfiguredReason(channel: NewsletterChannel): string {
    const st = this.status(channel);
    if (st.state === 'CONFIGURED' && channel === 'EMAIL' && !this.delivery.isConfigured())
      return 'Email is not available: the SMTP transport could not be started (restart the server after fixing SMTP_*)';
    return st.message;
  }

  /**
   * Safe connection test (no message is sent): SMTP handshake, a read-only WhatsApp phone-number lookup, a read-only
   * Twilio account lookup. A generic HTTP SMS gateway has no side-effect-free check, so it is reported UNTESTABLE
   * rather than guessed. Success means "the provider accepted the credentials", NOT that a message was delivered.
   */
  async testConnection(channel: NewsletterChannel): Promise<ProviderTestResult> {
    const st = this.status(channel);
    if (st.state === 'NOT_CONFIGURED') return { channel, state: 'NOT_CONFIGURED', message: st.message };
    if (st.state === 'INVALID') return { channel, state: 'INVALID', message: st.message };
    try {
      if (channel === 'EMAIL') {
        const rs = await this.delivery.verifyAll();
        const ok = rs.filter((r) => r.ok);
        if (ok.length) {
          const bad = rs.filter((r) => !r.ok);
          return { channel, state: 'CONNECTED', message: `SMTP server reachable and the login was accepted for: ${ok.map((r) => r.id).join(', ')} (no email was sent)${bad.length ? `. Not working: ${bad.map((r) => `${r.id} (${r.code ?? 'UNKNOWN'})`).join(', ')}` : ''}` };
        }
        const first = rs[0];
        return { channel, state: 'CONNECTION_FAILED', code: first?.code, message: `SMTP connection failed (${first?.code ?? 'UNKNOWN'}): ${this.smtpHint(first?.code)}` };
      }
      if (channel === 'WHATSAPP') {
        const res = await fetch(`${WA_API}/${this.env('WHATSAPP_PHONE_NUMBER_ID')}?fields=id`, {
          headers: { Authorization: `Bearer ${this.env('WHATSAPP_ACCESS_TOKEN')}` },
          signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
        });
        if (res.ok) return { channel, state: 'CONNECTED', message: 'WhatsApp Cloud API accepted the token and phone number ID (no message was sent)' };
        const hint = res.status === 401 || res.status === 403 ? 'the access token was rejected or expired' : res.status === 400 || res.status === 404 ? 'the phone number ID was not found for this token' : 'unexpected response';
        return { channel, state: 'CONNECTION_FAILED', code: `HTTP_${res.status}`, message: `WhatsApp check failed (HTTP ${res.status}): ${hint}` };
      }
      if (this.env('SMS_PROVIDER')?.toLowerCase() === 'twilio') {
        const sid = this.env('TWILIO_ACCOUNT_SID')!;
        const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}.json`, {
          headers: { Authorization: 'Basic ' + Buffer.from(`${sid}:${this.env('TWILIO_AUTH_TOKEN')}`).toString('base64') },
          signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
        });
        return res.ok
          ? { channel, state: 'CONNECTED', message: 'Twilio accepted the account credentials (no SMS was sent)' }
          : { channel, state: 'CONNECTION_FAILED', code: `HTTP_${res.status}`, message: `Twilio check failed (HTTP ${res.status}): ${res.status === 401 ? 'account SID or auth token rejected' : 'unexpected response'}` };
      }
      return { channel, state: 'UNTESTABLE', message: 'A generic HTTP SMS gateway has no side-effect-free test. Send a campaign to your own number to verify it.' };
    } catch (e) {
      const err = e as { name?: string; code?: string };
      const code = err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'TIMEOUT' : (err?.code ?? err?.name ?? 'NETWORK');
      return { channel, state: 'CONNECTION_FAILED', code, message: `Could not reach the provider (${code})` };
    }
  }

  private smtpHint(code?: string): string {
    if (code === 'EAUTH' || code === 'SMTP_535' || code === 'SMTP_534') return 'login rejected (check SMTP_USER / SMTP_PASSWORD; Gmail needs an App Password)';
    if (code === 'ECONNECTION' || code === 'ECONNREFUSED' || code === 'ENOTFOUND') return 'server not reachable (check SMTP_HOST / SMTP_PORT and outbound firewall)';
    if (code === 'ETIMEDOUT' || code === 'ESOCKET') return 'connection timed out or TLS mismatch (check SMTP_PORT and SMTP_SECURE: 587 + false, or 465 + true)';
    return 'see the server log for the error code';
  }

  async send(
    channel: NewsletterChannel,
    to: string,
    subject: string,
    body: string,
    opts?: { unsubscribe?: UnsubscribeSendOptions },
  ): Promise<SendResult> {
    if (!this.isConfigured(channel))
      throw new TemporarySendError(this.notConfiguredReason(channel));
    if (channel === 'EMAIL') {
      // defence in depth: campaigns saved before sanitisation existed are cleaned at send time too
      let html = sanitizeEmailHtml(body);
      let text = htmlToEmailText(html);
      const headers: Record<string, string> = {};
      if (opts?.unsubscribe) {
        const u = opts.unsubscribe;
        ({ html, text } = appendUnsubscribeFooter(html, text, u.pageUrl, u.footerAddress));
        headers['List-Unsubscribe'] = `<${u.oneClickUrl ?? u.pageUrl}>`;
        if (u.oneClickUrl) headers['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
      }
      const r = await this.delivery.send({ to, subject, html, text, ...(Object.keys(headers).length ? { headers } : {}) });
      return this.fromDelivery(r);
    }
    const text = htmlToPlainText(body).replace(/\s+/g, ' ').slice(0, 1000);
    return channel === 'WHATSAPP'
      ? this.whatsapp(to, text)
      : this.sms(to, text);
  }

  /**
   * Maps the provider-independent result onto the exceptions the dispatcher already understands:
   * PERMANENT -> PermanentSendError (never retried), UNKNOWN -> UnknownOutcomeError (never re-sent automatically),
   * AUTH -> ProviderAuthError (our credentials; slow retry), TEMPORARY -> plain Error (safe, bounded retry).
   */
  private fromDelivery(r: DeliveryResult): SendResult {
    if (r.outcome === 'ACCEPTED') return { providerMessageId: r.messageId };
    const msg = r.message ?? 'Email failed';
    if (r.outcome === 'PERMANENT') throw new PermanentSendError(msg);
    if (r.outcome === 'UNKNOWN') throw new UnknownOutcomeError(msg);
    if (r.outcome === 'AUTH') throw new ProviderAuthError(`${msg} (check the SMTP username/password)`);
    throw new TemporarySendError(msg);
  }

  // HTTP providers: a response tells us exactly what happened; a missing response does not.
  private async http(
    url: string,
    init: RequestInit,
    what: string,
  ): Promise<Response> {
    let res: Response;
    try {
      res = await fetch(url, { ...init, signal: AbortSignal.timeout(10000) });
    } catch (err) {
      const e = err as { name?: string; cause?: { code?: string } };
      const code = e?.cause?.code ?? '';
      if (
        ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNABORTED'].includes(
          code,
        )
      ) {
        throw new TemporarySendError(`${what} unreachable (${code})`); // never reached the provider: safe to retry
      }
      throw new UnknownOutcomeError(
        `${what}: no answer from the provider (${e?.name ?? code ?? 'network error'})`,
      );
    }
    if (res.status >= 500)
      throw new UnknownOutcomeError(`${what} returned HTTP ${res.status}`);
    if (res.status === 429)
      throw new TemporarySendError(`${what} is rate limiting (HTTP 429)`); // not sent: retry later
    return res;
  }

  private async json(res: Response): Promise<any> {
    try {
      return await res.json();
    } catch {
      return {};
    }
  }

  private async whatsapp(to: string, text: string): Promise<SendResult> {
    const id = this.env('WHATSAPP_PHONE_NUMBER_ID');
    const template = this.env('WHATSAPP_TEMPLATE_NAME');
    const payload = template
      ? {
          messaging_product: 'whatsapp',
          to,
          type: 'template',
          template: {
            name: template,
            language: { code: this.env('WHATSAPP_TEMPLATE_LANG') || 'en' },
            components: [
              { type: 'body', parameters: [{ type: 'text', text }] },
            ],
          },
        }
      : {
          messaging_product: 'whatsapp',
          to,
          type: 'text',
          text: { body: text },
        };
    const res = await this.http(
      `${WA_API}/${id}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.env('WHATSAPP_ACCESS_TOKEN')}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      },
      'WhatsApp',
    );
    const j = await this.json(res);
    if (!res.ok)
      throw new PermanentSendError(
        `WhatsApp rejected the message: ${j?.error?.message ?? res.status}`.slice(
          0,
          300,
        ),
      );
    return { providerMessageId: j?.messages?.[0]?.id };
  }

  private async sms(to: string, text: string): Promise<SendResult> {
    if (this.env('SMS_PROVIDER')?.toLowerCase() === 'twilio') {
      const sid = this.env('TWILIO_ACCOUNT_SID')!;
      const res = await this.http(
        `https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`,
        {
          method: 'POST',
          headers: {
            Authorization:
              'Basic ' +
              Buffer.from(`${sid}:${this.env('TWILIO_AUTH_TOKEN')}`).toString(
                'base64',
              ),
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({
            To: `+${to}`,
            From: this.env('SMS_SENDER')!,
            Body: text,
          }).toString(),
        },
        'SMS',
      );
      const j = await this.json(res);
      if (!res.ok)
        throw new PermanentSendError(
          `SMS rejected the message: ${j?.message ?? res.status}`.slice(0, 300),
        );
      return { providerMessageId: j?.sid };
    }
    const url = this.env('SMS_API_URL')!
      .replace('{to}', encodeURIComponent(to))
      .replace('{message}', encodeURIComponent(text))
      .replace('{sender}', encodeURIComponent(this.env('SMS_SENDER')!));
    const key = this.env('SMS_API_KEY');
    const res = await this.http(
      url,
      { headers: key ? { Authorization: `Bearer ${key}` } : undefined },
      'SMS gateway',
    );
    if (!res.ok)
      throw new PermanentSendError(
        `SMS gateway rejected the message (HTTP ${res.status})`,
      );
    return {};
  }
}
