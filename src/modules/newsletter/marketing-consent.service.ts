/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NewsletterChannel, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditLogService } from '../rbac/audit-log.service';
import { cleanEnv } from '../../config/smtp.config';
import {
  createUnsubscribeToken,
  maskTarget,
  readUnsubscribeSecrets,
  verifyUnsubscribeToken,
  type SuppressibleChannel,
  type UnsubscribeSecrets,
} from './unsubscribe-token.util';

/** Version of the wording shown next to the public sign-up form; stored as consent evidence. */
export const CONSENT_TEXT_VERSION = 'signup-v1';

export interface UnsubscribeLinks {
  /** the confirmation page (GET never unsubscribes: mail scanners/prefetchers follow links) */
  pageUrl: string;
  /** RFC 8058 one-click POST endpoint, or null when API_PUBLIC_URL is not configured */
  oneClickUrl: string | null;
}

type Db = Prisma.TransactionClient | PrismaService;

const trimUrl = (v: string | undefined) => v?.replace(/\/+$/, '');

@Injectable()
export class MarketingConsentService implements OnModuleInit {
  private readonly logger = new Logger(MarketingConsentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly audit: AuditLogService,
  ) {}

  /** One clear, secret-free line at boot: is marketing email allowed to be sent? */
  onModuleInit() {
    const problem = this.unsubscribeProblem();
    if (problem)
      this.logger.warn(
        `Marketing email is DISABLED until unsubscribe is configured: ${problem}. Newsletter emails are refused (transactional email is unaffected).`,
      );
    else
      this.logger.log(
        `Marketing unsubscribe ready (one-click header ${this.apiBase() ? 'enabled' : 'disabled: API_PUBLIC_URL is not set'})`,
      );
  }

  /** Same best-effort audit write, for the dispatcher and other callers. */
  async recordAudit(entry: Parameters<AuditLogService['record']>[0]) {
    await this.auditSafe(entry);
  }

  /** The change is already committed: a failed audit write is logged loudly but must not turn it into a 500. */
  private async auditSafe(entry: Parameters<AuditLogService['record']>[0]) {
    try {
      await this.audit.record(entry);
    } catch (err) {
      this.logger.error(`Audit write failed for ${entry.action}: ${err instanceof Error ? err.message : err}`);
    }
  }

  // ------------------------------------------------------------ configuration

  private read = (k: string) => this.config.get<string>(k) ?? process.env[k];

  private secrets(): UnsubscribeSecrets | null {
    return readUnsubscribeSecrets(this.read).secrets;
  }

  /** Public storefront origin (WEB_APP_URL), for building links in other modules' e-mails. */
  webBaseUrl(): string | undefined {
    return this.webBase();
  }

  private webBase(): string | undefined {
    return trimUrl(
      cleanEnv(this.read('WEB_APP_URL')) ??
        cleanEnv((this.read('CORS_ORIGINS') ?? '').split(',')[0]),
    );
  }

  private apiBase(): string | undefined {
    return trimUrl(cleanEnv(this.read('API_PUBLIC_URL')));
  }

  /** Why marketing EMAIL cannot be sent right now (variable names only), or null when it can. */
  unsubscribeProblem(): string | null {
    const r = readUnsubscribeSecrets(this.read);
    if (!r.secrets) return r.problem ?? 'Unsubscribe is not configured';
    if (!this.webBase())
      return 'WEB_APP_URL is not set (the address of the unsubscribe page)';
    return null;
  }

  async complianceStatus() {
    const problem = this.unsubscribeProblem();
    return {
      // contacts from the old public form with no recorded consent, waiting for the owner's decision
      legacyUnconfirmed: await this.prisma.subscriber.count({
        where: { consentStatus: 'NONE', consentSource: 'legacy_signup' },
      }),
      unsubscribeReady: problem === null,
      problem,
      oneClickUnsubscribe: !!this.apiBase(),
      consentTextVersion: CONSENT_TEXT_VERSION,
      footerAddressConfigured: !!cleanEnv(this.read('NEWSLETTER_FOOTER_ADDRESS')),
      // there is no inbound webhook for WhatsApp/SMS replies, so opt-outs on those channels are recorded by an admin
      whatsappSmsOptOut: 'manual',
    };
  }

  footerAddress(): string | undefined {
    return cleanEnv(this.read('NEWSLETTER_FOOTER_ADDRESS'));
  }

  /** null when unsubscribe is not configured: the caller must then NOT send the marketing email. */
  buildLinks(
    channel: SuppressibleChannel,
    target: string,
    campaignId?: string,
  ): UnsubscribeLinks | null {
    const secrets = this.secrets();
    const web = this.webBase();
    if (!secrets || !web) return null;
    const t = encodeURIComponent(createUnsubscribeToken({ channel, target, campaignId }, secrets));
    const api = this.apiBase();
    return {
      pageUrl: `${web}/unsubscribe?t=${t}`,
      oneClickUrl: api ? `${api}/v1/unsubscribe/one-click?t=${t}` : null,
    };
  }

  // -------------------------------------------------------------- suppression

  /** Batch lookup (no N+1): which of these addresses are on the ACTIVE suppression list for the channel. */
  async suppressedSet(channel: NewsletterChannel, targets: string[]): Promise<Set<string>> {
    const out = new Set<string>();
    const unique = [...new Set(targets)];
    for (let i = 0; i < unique.length; i += 1000) {
      const rows = await this.prisma.marketingSuppression.findMany({
        where: { channel, liftedAt: null, target: { in: unique.slice(i, i + 1000) } },
        select: { target: true },
      });
      rows.forEach((r: { target: string }) => out.add(r.target));
    }
    return out;
  }

  /** Same, across channels, for the dispatcher: keys are `${channel}:${target}`. */
  async suppressedKeys(pairs: Array<{ channel: NewsletterChannel; target: string }>): Promise<Set<string>> {
    const out = new Set<string>();
    const byChannel = new Map<NewsletterChannel, string[]>();
    for (const p of pairs) byChannel.set(p.channel, [...(byChannel.get(p.channel) ?? []), p.target]);
    for (const [channel, targets] of byChannel)
      (await this.suppressedSet(channel, targets)).forEach((t) => out.add(`${channel}:${t}`));
    return out;
  }

  /** Idempotent: an already-active suppression is left untouched (its original time/source stay as evidence). */
  private async suppressOne(
    db: Db,
    channel: NewsletterChannel,
    target: string,
    meta: { source: string; reason?: 'UNSUBSCRIBED' | 'ADMIN_BLOCK'; campaignId?: string },
  ): Promise<{ created: boolean }> {
    const existing = await db.marketingSuppression.findUnique({
      where: { channel_target: { channel, target } },
      select: { liftedAt: true },
    });
    if (existing && existing.liftedAt === null) return { created: false };
    await db.marketingSuppression.upsert({
      where: { channel_target: { channel, target } },
      create: { channel, target, reason: meta.reason ?? 'UNSUBSCRIBED', source: meta.source, campaignId: meta.campaignId ?? null },
      update: {
        liftedAt: null, liftedById: null, liftNote: null,
        reason: meta.reason ?? 'UNSUBSCRIBED', source: meta.source, campaignId: meta.campaignId ?? null,
      },
    });
    return { created: true };
  }

  /** Every address of the contact that owns `target` (a person with several e-mails opts out as a whole). */
  private async relatedTargets(db: Db, channel: SuppressibleChannel, target: string): Promise<string[]> {
    const contact = await db.subscriber.findFirst({
      where: channel === 'EMAIL' ? { OR: [{ email: target }, { extraEmails: { has: target } }] } : { phone: target },
      select: { email: true, extraEmails: true },
    });
    const all = new Set<string>([target]);
    if (channel === 'EMAIL' && contact) {
      if (contact.email) all.add(contact.email.toLowerCase());
      contact.extraEmails.forEach((e: string) => all.add(e.toLowerCase()));
    }
    return [...all];
  }

  // ----------------------------------------------------- public unsubscribe

  /**
   * Public, no login. Same answer however many times it is called (idempotent). An invalid/tampered token
   * returns { ok: false } with no further detail, and the endpoint never accepts a raw address, so it cannot be
   * used to discover who is on the list.
   */
  async unsubscribeWithToken(
    token: unknown,
    source: 'unsubscribe_link' | 'one_click',
  ): Promise<{ ok: true; channel: SuppressibleChannel; alreadyUnsubscribed: boolean } | { ok: false }> {
    const secrets = this.secrets();
    const p = secrets ? verifyUnsubscribeToken(token, secrets) : null;
    if (!p) return { ok: false };
    const alreadyUnsubscribed = await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      let already = true;
      for (const t of await this.relatedTargets(tx, p.channel, p.target)) {
        const r = await this.suppressOne(tx, p.channel, t, { source, campaignId: p.campaignId });
        if (r.created) already = false;
      }
      // Keep the contact record consistent with the suppression: whoever owns this address is now WITHDRAWN (the
      // original consent evidence - time, source, note - is left as it was; withdrawnAt records the opt-out). Runs on
      // every call, so a repeat or a suppression that predates this rule also heals the record. Consent is held per
      // contact, so an opt-out on one channel withdraws the contact's marketing consent as a whole: the conservative
      // direction. The suppression row stays the permanent, per-channel source of truth and always wins.
      const owner = await tx.subscriber.findFirst({
        where:
          p.channel === 'EMAIL' ? { OR: [{ email: p.target }, { extraEmails: { has: p.target } }] } : { phone: p.target },
        select: { id: true },
      });
      if (owner)
        await tx.subscriber.updateMany({
          where: { id: owner.id, consentStatus: { not: 'WITHDRAWN' } },
          data: { consentStatus: 'WITHDRAWN', withdrawnAt: new Date() },
        });
      return already;
    });
    // structured log WITHOUT the address
    this.logger.log(`Unsubscribe recorded (channel=${p.channel}, source=${source}, repeat=${alreadyUnsubscribed})`);
    if (!alreadyUnsubscribed)
      await this.auditSafe({
        actorId: null, // done by the recipient, not by staff
        action: 'newsletter.unsubscribe',
        module: 'newsletter',
        entityId: p.campaignId ?? null,
        after: { channel: p.channel, source, target: maskTarget(p.channel, p.target) },
      });
    return { ok: true, channel: p.channel, alreadyUnsubscribed };
  }

  /** What the confirmation page may show: the channel and a MASKED address. Nothing else. */
  async tokenInfo(token: unknown): Promise<
    { valid: false } | { valid: true; channel: SuppressibleChannel; masked: string; alreadyUnsubscribed: boolean }
  > {
    const secrets = this.secrets();
    const p = secrets ? verifyUnsubscribeToken(token, secrets) : null;
    if (!p) return { valid: false };
    const active = (await this.suppressedSet(p.channel, [p.target])).has(p.target);
    return { valid: true, channel: p.channel, masked: maskTarget(p.channel, p.target), alreadyUnsubscribed: active };
  }

  // ------------------------------------------------------------ admin actions

  private contactTargets(c: { email: string | null; extraEmails: string[]; phone: string | null }) {
    const emails = [c.email, ...c.extraEmails].filter((e): e is string => !!e).map((e) => e.toLowerCase());
    return { emails: [...new Set(emails)], phone: c.phone };
  }

  private async loadContact(id: string) {
    const c = await this.prisma.subscriber.findUnique({ where: { id } });
    if (!c) throw new NotFoundException('Contact not found');
    return c;
  }

  /**
   * Records explicit marketing consent for a contact (evidence: source, note, admin, time).
   * A contact that unsubscribed can only be re-subscribed by an explicit `reconsent` with a real evidence note;
   * that lifts the suppression. Nothing else (import, edit, sign-up form) can.
   */
  async recordConsent(
    contactId: string,
    input: { note: string; reconsent?: boolean },
    adminId: string | null,
  ) {
    const note = input.note.trim();
    if (note.length < 5) throw new BadRequestException('Describe how consent was obtained (at least 5 characters)');
    const c = await this.loadContact(contactId);
    const { emails, phone } = this.contactTargets(c);
    const active = await this.prisma.marketingSuppression.findMany({
      where: {
        liftedAt: null,
        OR: [
          ...(emails.length ? [{ channel: 'EMAIL' as const, target: { in: emails } }] : []),
          ...(phone ? [{ channel: { in: ['WHATSAPP', 'SMS'] as NewsletterChannel[] }, target: phone }] : []),
        ],
      },
      select: { id: true, channel: true },
    });
    if ((active.length > 0 || c.consentStatus === 'WITHDRAWN') && !input.reconsent) {
      throw new ConflictException({
        code: 'RECONSENT_REQUIRED',
        message:
          'This contact unsubscribed or withdrew consent. Re-subscribe them only if they clearly asked to be, and confirm with re-consent evidence.',
        channels: [...new Set(active.map((a: { channel: string }) => a.channel))],
      });
    }
    if (input.reconsent && note.length < 10)
      throw new BadRequestException('Re-consent needs a clear evidence note (at least 10 characters)');
    const before = { consentStatus: c.consentStatus, consentAt: c.consentAt, consentSource: c.consentSource, consentNote: c.consentNote, suppressed: active.length };
    const source = input.reconsent && (active.length > 0 || c.consentStatus === 'WITHDRAWN') ? 'reconsent' : 'admin_manual';
    const now = new Date();
    const updated = await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      if (active.length)
        await tx.marketingSuppression.updateMany({
          where: { id: { in: active.map((a: { id: string }) => a.id) } },
          data: { liftedAt: now, liftedById: adminId, liftNote: note.slice(0, 300) },
        });
      return tx.subscriber.update({
        where: { id: contactId },
        data: {
          consentStatus: 'OPTED_IN', consentAt: now, consentSource: source, consentNote: note.slice(0, 300),
          consentRecordedById: adminId, withdrawnAt: null,
        },
      });
    });
    await this.auditSafe({
      actorId: adminId, action: source === 'reconsent' ? 'newsletter.consent.reconsent' : 'newsletter.consent.record',
      module: 'newsletter', entityId: contactId, before,
      after: { consentStatus: 'OPTED_IN', consentSource: source, consentNote: note.slice(0, 300), liftedSuppressions: active.length },
    });
    return updated;
  }

  /** Admin records that a contact withdrew (e.g. replied STOP on WhatsApp/SMS, or asked by phone). */
  async withdrawContact(contactId: string, adminId: string | null, note?: string) {
    const c = await this.loadContact(contactId);
    const { emails, phone } = this.contactTargets(c);
    const evidence = (note ?? '').trim().slice(0, 300) || null;
    const updated = await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      for (const e of emails) await this.suppressOne(tx, 'EMAIL', e, { source: 'admin' });
      if (phone) {
        await this.suppressOne(tx, 'WHATSAPP', phone, { source: 'admin' });
        await this.suppressOne(tx, 'SMS', phone, { source: 'admin' });
      }
      return tx.subscriber.update({
        where: { id: contactId },
        data: { consentStatus: 'WITHDRAWN', withdrawnAt: new Date(), consentNote: evidence ?? c.consentNote, consentRecordedById: adminId },
      });
    });
    await this.auditSafe({
      actorId: adminId, action: 'newsletter.consent.withdraw', module: 'newsletter', entityId: contactId,
      before: { consentStatus: c.consentStatus }, after: { consentStatus: 'WITHDRAWN', note: evidence },
    });
    return updated;
  }

  async listSuppressions(q: { page?: number; limit?: number; search?: string; channel?: NewsletterChannel; includeLifted?: boolean }) {
    const limit = Math.min(100, Math.max(1, q.limit ?? 20));
    const page = Math.max(1, q.page ?? 1);
    const where: Prisma.MarketingSuppressionWhereInput = {
      ...(q.includeLifted ? {} : { liftedAt: null }),
      ...(q.channel ? { channel: q.channel } : {}),
      ...(q.search ? { target: { contains: q.search.toLowerCase(), mode: 'insensitive' as const } } : {}),
    };
    const [data, total] = await Promise.all([
      this.prisma.marketingSuppression.findMany({ where, skip: (page - 1) * limit, take: limit, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }] }),
      this.prisma.marketingSuppression.count({ where }),
    ]);
    return { data, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  /** One batched query for a page of contacts: which channels each contact is suppressed on (no N+1). */
  async suppressionFlags(
    contacts: Array<{ id: string; email: string | null; extraEmails: string[]; phone: string | null }>,
  ): Promise<Map<string, { email: boolean; whatsapp: boolean; sms: boolean }>> {
    const flags = new Map<string, { email: boolean; whatsapp: boolean; sms: boolean }>();
    const targets = new Set<string>();
    for (const c of contacts) {
      const t = this.contactTargets(c);
      t.emails.forEach((e) => targets.add(e));
      if (t.phone) targets.add(t.phone);
    }
    const rows = targets.size
      ? await this.prisma.marketingSuppression.findMany({
          where: { liftedAt: null, target: { in: [...targets] } },
          select: { channel: true, target: true },
        })
      : [];
    const has = (ch: string, t: string) => rows.some((r: { channel: string; target: string }) => r.channel === ch && r.target === t);
    for (const c of contacts) {
      const t = this.contactTargets(c);
      flags.set(c.id, {
        email: t.emails.some((e) => has('EMAIL', e)),
        whatsapp: !!t.phone && has('WHATSAPP', t.phone),
        sms: !!t.phone && has('SMS', t.phone),
      });
    }
    return flags;
  }

  /**
   * The owner's single, explicit decision about contacts that signed up through the storefront form before consent
   * evidence existed (the migration deliberately opted nobody in). Promotes ONLY contacts that are still NONE with
   * source legacy_signup and no active e-mail opt-out; WITHDRAWN and suppressed contacts are never touched. The note
   * is stored as the evidence and the action is audited. Cursor-paged: never loads the whole table.
   */
  async confirmLegacySignups(note: string, adminId: string | null) {
    const evidence = note.trim();
    if (evidence.length < 20)
      throw new BadRequestException('Describe why these sign-ups count as consent (at least 20 characters)');
    const now = new Date();
    let confirmed = 0;
    let skippedSuppressed = 0;
    let cursor = '';
    for (;;) {
      const page = await this.prisma.subscriber.findMany({
        where: { consentStatus: 'NONE', consentSource: 'legacy_signup', ...(cursor ? { id: { gt: cursor } } : {}) },
        orderBy: { id: 'asc' },
        take: 500,
        select: { id: true, email: true, extraEmails: true, phone: true },
      });
      if (page.length === 0) break;
      cursor = page[page.length - 1].id;
      const emails = page.flatMap((c: { email: string | null; extraEmails: string[] }) => this.contactTargets({ ...c, phone: null }).emails);
      const suppressed = await this.suppressedSet('EMAIL', emails);
      const ok = page
        .filter((c: { email: string | null; extraEmails: string[] }) => !this.contactTargets({ ...c, phone: null }).emails.some((e) => suppressed.has(e)))
        .map((c: { id: string }) => c.id);
      skippedSuppressed += page.length - ok.length;
      if (ok.length) {
        await this.prisma.subscriber.updateMany({
          where: { id: { in: ok }, consentStatus: 'NONE', consentSource: 'legacy_signup' },
          data: {
            consentStatus: 'OPTED_IN', consentAt: now, consentSource: 'legacy_confirmed',
            consentNote: evidence.slice(0, 300), consentRecordedById: adminId,
          },
        });
        confirmed += ok.length;
      }
    }
    await this.auditSafe({
      actorId: adminId, action: 'newsletter.consent.legacy_confirm', module: 'newsletter',
      after: { confirmed, skippedSuppressed, note: evidence.slice(0, 300) },
    });
    return { confirmed, skippedSuppressed };
  }
}
