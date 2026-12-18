import * as nodemailer from 'nodemailer';
import {
  SMTP_TIMEOUTS,
  type SmtpEnv,
} from '../../config/smtp.config';

/**
 * Provider-independent email delivery contract.
 *
 * Every provider returns the SAME normalised DeliveryResult and NEVER throws, so one provider's failure can never
 * corrupt the caller's state. The single most important field is `notAccepted`: it is true ONLY when we positively
 * know the provider did not take the message (could not connect, authentication refused, a 4xx/5xx reply before
 * the message body was accepted). Retrying on another provider is allowed only in that case; if the provider MAY
 * have accepted the message (timeout/reset while the body was in flight) the outcome is UNKNOWN and the message is
 * never sent again automatically, because that could deliver it twice.
 */
export type DeliveryOutcome =
  | 'ACCEPTED' // the provider took the message (acceptance is NOT proof of inbox delivery)
  | 'TEMPORARY' // not accepted, trying later may work (connection problem, 4xx reply)
  | 'PERMANENT' // not accepted and retrying cannot help (invalid/refused recipient, 5xx reply)
  | 'AUTH' // not accepted: the provider rejected our credentials (a configuration problem, not the recipient)
  | 'UNKNOWN'; // the provider may or may not have accepted it

export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text?: string;
  /** extra headers, e.g. List-Unsubscribe */
  headers?: Record<string, string>;
}

export interface DeliveryResult {
  outcome: DeliveryOutcome;
  /** adapter id that produced this result, e.g. "smtp" / "smtp2" */
  provider: string;
  notAccepted: boolean;
  messageId?: string;
  /** short machine code (ECONNREFUSED / EAUTH / SMTP_550 ...) - never a secret */
  code?: string;
  /** human-readable, already redacted */
  message?: string;
}

export interface EmailProviderAdapter {
  readonly id: string;
  isConfigured(): boolean;
  /** variable NAMES / problems only, never values */
  configProblems(): string[];
  verify(): Promise<{ ok: boolean; code?: string }>;
  send(msg: EmailMessage): Promise<DeliveryResult>;
  /** release pooled connections (application shutdown) */
  close(): void;
}

// Commands that are provably issued BEFORE the message body is transmitted. An error while one of these is the
// current command means the message never left us.
const PRE_DATA = /^(CONN|EHLO|HELO|LHLO|STARTTLS|AUTH.*|MAIL FROM|RCPT TO)$/i;
// Raised by the operating system / TLS layer BEFORE any SMTP conversation exists: the message never left us.
const CONNECT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ETLS']);
// Can happen at ANY point of an established session, including after the message body was sent and before the
// server's final reply (the server may already have accepted it). Safe only when the failing command is provably
// before the body (see PRE_DATA); anything else, including a missing command, is UNKNOWN.
// 'ECONNECTION' is nodemailer's generic code, used both for "could not connect" (command CONN) and for
// "connection closed unexpectedly" mid-session.
const AMBIGUOUS_CODES = new Set(['ETIMEDOUT', 'ECONNRESET', 'EPIPE', 'ESOCKET', 'ECONNECTION', 'ECONNABORTED']);

interface SmtpErrorLike {
  code?: string;
  command?: string;
  responseCode?: number;
  message?: string;
}

/** Removes credential values that could appear inside a library error message. */
export function redactSecrets(msg: string, secrets: Array<string | undefined>): string {
  let out = msg;
  for (const s of secrets) if (s && s.length >= 3) out = out.split(s).join('***');
  return out.replace(/\s+/g, ' ').slice(0, 300);
}

/**
 * Pure classification of a nodemailer/SMTP error. Order matters and every branch is conservative:
 * anything that is not positively recognised as "not accepted" is UNKNOWN.
 */
export function classifySmtpError(
  err: unknown,
  provider: string,
  secrets: Array<string | undefined> = [],
): DeliveryResult {
  const e = (err ?? {}) as SmtpErrorLike;
  const message = redactSecrets(`Email failed: ${e.message ?? String(err)}`, secrets);
  const code = e.code ?? (e.responseCode ? `SMTP_${e.responseCode}` : undefined);
  const base = { provider, code, message };

  // 1. authentication refused: a provider/configuration problem, nothing was accepted
  if (
    e.code === 'EAUTH' ||
    (typeof e.responseCode === 'number' && [530, 534, 535, 538].includes(e.responseCode))
  )
    return { ...base, outcome: 'AUTH', notAccepted: true };

  // 2. the server answered with a status line: it tells us exactly what happened
  if (typeof e.responseCode === 'number') {
    if (e.responseCode >= 500)
      return { ...base, outcome: 'PERMANENT', notAccepted: true };
    if (e.responseCode >= 400)
      return { ...base, outcome: 'TEMPORARY', notAccepted: true };
  }
  // 3. recipient refused locally by nodemailer (invalid envelope) - retrying cannot help
  if (e.code === 'EENVELOPE')
    return { ...base, outcome: 'PERMANENT', notAccepted: true };

  // 4. could not connect / TLS or DNS failure: the message never left us
  if (e.code && CONNECT_CODES.has(e.code))
    return { ...base, outcome: 'TEMPORARY', notAccepted: true };

  // 5. timeout / reset: safe ONLY if it happened before the body was sent
  if (e.code && AMBIGUOUS_CODES.has(e.code)) {
    return e.command && PRE_DATA.test(e.command)
      ? { ...base, outcome: 'TEMPORARY', notAccepted: true }
      : { ...base, outcome: 'UNKNOWN', notAccepted: false };
  }

  // 6. anything we do not positively recognise: never assume it was not sent
  return { ...base, outcome: 'UNKNOWN', notAccepted: false };
}

/** Pure: is it safe to hand this message to ANOTHER provider after `r`? */
export function isSafeToFallBack(r: DeliveryResult): boolean {
  return r.notAccepted && (r.outcome === 'AUTH' || r.outcome === 'TEMPORARY');
}

type Transporter = Pick<nodemailer.Transporter, 'sendMail' | 'verify' | 'close'>;

export interface SmtpTimeouts {
  connectionTimeout?: number;
  greetingTimeout?: number;
  socketTimeout?: number;
}

export interface SmtpProviderOptions {
  /** reuse connections (bulk sending). Defaults to true. */
  pool?: boolean;
  /** shorter timeouts for tests against a local fake server; production uses SMTP_TIMEOUTS */
  timeouts?: SmtpTimeouts;
  /** test seam */
  transportFactory?: (env: SmtpEnv, pool: boolean) => Transporter;
}

const defaultFactory = (
  env: SmtpEnv,
  pool: boolean,
  timeouts: SmtpTimeouts = {},
): Transporter =>
  nodemailer.createTransport({
    host: env.host,
    port: Number.isFinite(env.port) ? env.port : 587,
    secure: env.secure,
    ...SMTP_TIMEOUTS,
    ...timeouts,
    ...(pool ? { pool: true, maxConnections: 5, maxMessages: 100 } : {}),
    ...(env.user || env.password
      ? { auth: { user: env.user, pass: env.password } }
      : {}),
  } as nodemailer.TransportOptions);

export class SmtpEmailProvider implements EmailProviderAdapter {
  private transporter: Transporter | null = null;
  private readonly problems: string[] = [];

  constructor(
    readonly id: string,
    private readonly env: SmtpEnv,
    private readonly prefix: string,
    opts: SmtpProviderOptions = {},
  ) {
    if (!env.host) this.problems.push(`${prefix}_HOST is not set`);
    if (!Number.isFinite(env.port))
      this.problems.push(`${prefix}_PORT must be a number (got "${env.portRaw}")`);
    if (!env.fromAddress)
      this.problems.push(`${prefix}_FROM_ADDRESS is not set`);
    if ((env.user && !env.password) || (!env.user && env.password))
      this.problems.push(`${prefix}_USER and ${prefix}_PASSWORD must be set together`);
    if (this.problems.length === 0) {
      try {
        this.transporter = opts.transportFactory
          ? opts.transportFactory(env, opts.pool ?? true)
          : defaultFactory(env, opts.pool ?? true, opts.timeouts);
      } catch {
        this.problems.push(`The ${prefix} transport could not be initialised`);
      }
    }
  }

  isConfigured(): boolean {
    return this.transporter !== null;
  }

  configProblems(): string[] {
    return [...this.problems];
  }

  async verify(): Promise<{ ok: boolean; code?: string }> {
    if (!this.transporter) return { ok: false, code: 'NOT_CONFIGURED' };
    try {
      await this.transporter.verify();
      return { ok: true };
    } catch (err) {
      const e = err as SmtpErrorLike;
      return {
        ok: false,
        code: e?.code ?? (e?.responseCode ? `SMTP_${e.responseCode}` : 'UNKNOWN'),
      };
    }
  }

  async send(msg: EmailMessage): Promise<DeliveryResult> {
    if (!this.transporter)
      return {
        provider: this.id,
        outcome: 'TEMPORARY',
        notAccepted: true,
        code: 'NOT_CONFIGURED',
        message: `${this.prefix} is not configured: ${this.problems.join('; ')}`,
      };
    const secrets = [this.env.password, this.env.user];
    try {
      const info = (await this.transporter.sendMail({
        from: `"${this.env.fromName.replace(/["\r\n]/g, '')}" <${this.env.fromAddress}>`,
        to: msg.to,
        subject: msg.subject,
        html: msg.html,
        ...(msg.text ? { text: msg.text } : {}),
        ...(msg.headers ? { headers: msg.headers } : {}),
      })) as { accepted?: unknown[]; rejected?: unknown[]; messageId?: string };
      const accepted = info?.accepted?.length ?? 0;
      const rejected = info?.rejected?.length ?? 0;
      if (accepted === 0 && rejected > 0)
        return {
          provider: this.id,
          outcome: 'PERMANENT',
          notAccepted: true,
          code: 'REJECTED',
          message: 'The server refused the recipient address',
        };
      return {
        provider: this.id,
        outcome: 'ACCEPTED',
        notAccepted: false,
        messageId: info?.messageId,
      };
    } catch (err) {
      return classifySmtpError(err, this.id, secrets);
    }
  }

  close(): void {
    try {
      this.transporter?.close();
    } catch {
      /* shutting down: nothing useful to do */
    }
  }
}
