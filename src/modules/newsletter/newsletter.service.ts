/* eslint-disable @typescript-eslint/no-unsafe-assignment */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/* eslint-disable @typescript-eslint/no-unsafe-return */
/* eslint-disable @typescript-eslint/no-unnecessary-type-assertion */
import {
  htmlToEmailText,
  htmlToPlainText,
  isBlankEmailHtml,
  sanitizeEmailHtml,
} from './email-html.util';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Logger,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { NewsletterChannel, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  cleanCell,
  normalizeEmail,
  normalizePhone,
} from '../../common/utils/contact.util';
import { MessagingService } from './messaging.service';
import { NewsletterDispatcher } from './newsletter.dispatcher';
import { MarketingConsentService } from './marketing-consent.service';
import { AuditLogService } from '../rbac/audit-log.service';
import { mergeCandidates, summarize, type Candidate, type ExclusionKind, type SourceType } from './audience.merge';
import { computeCounters, displayStatus, displayStatusWhere, type DisplayStatus } from './recipient-status';
import {
  ADDRESS_CHANGED_NOTE,
  freshConsentRequired,
  importConsentAction,
  targetsForContact,
  type ExcludedCounts,
  type ImportConsent,
} from './consent.policy';
import {
  ContactInputDto,
  ContactsQueryDto,
  AudiencePreviewDto,
  CreateNewsletterCampaignDto,
  ImportConsentDto,
  ImportRowDto,
  CustomersQueryDto,
  EventsQueryDto,
  NewsletterAudienceDto,
  PurchasersQueryDto,
  RecipientsQueryDto,
} from './dto/create-newsletter-campaign.dto';

const MAX_RECIPIENTS = 5000;
export type UnknownDecision = 'CONFIRMED_SENT' | 'CONFIRMED_NOT_SENT' | 'RETRY_AT_OWN_RISK';
// Orders that count as a real purchase for the SKU filter.
const PURCHASE_STATUSES = [
  'CONFIRMED',
  'PROCESSING',
  'READY_TO_SHIP',
  'SHIPPED',
  'COMPLETED',
] as const;

interface Target {
  target: string;
  email: string | null;
  phone: string | null;
  name: string | null;
  subscriberId: string | null;
  /** Why the recipient is not sent (invalid address / excluded at selection). Rows with a reason are never PENDING. */
  skipReason?: string;
  /** Stored status of an excluded row: SKIPPED (invalid address, counted as an error) or SUPPRESSED (consent/suppression). */
  excludeStatus?: 'SKIPPED' | 'SUPPRESSED';
  // RECIPIENT SOURCES: winning source, every matching source (record ids only) and the manual-entry consent link
  sourceType?: SourceType;
  sources?: Array<{ type: SourceType; ref: string | null }>;
  manualRecipientId?: string | null;
}

const EXPLICIT_REASON: Record<ExclusionKind, string> = {
  suppressed: 'Unsubscribed or on the suppression list',
  withdrawn: 'Marketing consent was withdrawn',
  noConsent: 'No marketing consent recorded',
  invalid: 'No valid address',
  inactive: 'Customer account is inactive',
};

const pageOf = (page?: number, limit?: number, dflt = 20) => {
  const l = Math.min(100, Math.max(1, limit ?? dflt));
  const p = Math.max(1, page ?? 1);
  return { page: p, limit: l, skip: (p - 1) * l };
};

@Injectable()
export class NewsletterService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly messaging: MessagingService,
    private readonly dispatcher: NewsletterDispatcher,
    private readonly consent: MarketingConsentService,
    private readonly audit: AuditLogService,
  ) {}

  private readonly logger = new Logger(NewsletterService.name);

  /** Best-effort: the admin action is already committed, so an audit failure is logged, not turned into a 500. */
  private async auditSafe(entry: Parameters<AuditLogService['record']>[0]) {
    try {
      await this.audit.record(entry);
    } catch (err) {
      this.logger.error(`Audit write failed for ${entry.action}: ${err instanceof Error ? err.message : err}`);
    }
  }

  // ----------------------------------------------------------------- contacts

  // PHASE 12B: public (the subscriber CSV export reuses the Contacts list filter instead of re-implementing it) and
  // extended with the optional source / created-date filters. The Contacts list itself never passes them.
  contactWhere(q: {
    search?: string;
    statusChannel?: NewsletterChannel;
    status?: string;
    consent?: 'NONE' | 'OPTED_IN' | 'WITHDRAWN';
    source?: string;
    createdFrom?: string;
    createdTo?: string;
  }): Prisma.SubscriberWhereInput {
    const and: Prisma.SubscriberWhereInput[] = [];
    if (q.consent) and.push({ consentStatus: q.consent });
    if (q.source) and.push({ source: q.source });
    const day = (v: string, end: boolean) => new Date(/^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T${end ? '23:59:59.999' : '00:00:00.000'}Z` : v);
    if (q.createdFrom) and.push({ createdAt: { gte: day(q.createdFrom, false) } });
    if (q.createdTo) and.push({ createdAt: { lte: day(q.createdTo, true) } });
    if (q.search) {
      const c = { contains: q.search, mode: 'insensitive' as const };
      and.push({
        OR: [
          { name: c },
          { email: c },
          { phone: c },
          { extraEmails: { has: q.search.toLowerCase() } },
        ],
      });
    }
    if (q.statusChannel && q.status) {
      const f =
        q.statusChannel === 'EMAIL'
          ? 'emailStatus'
          : q.statusChannel === 'WHATSAPP'
            ? 'whatsappStatus'
            : 'smsStatus';
      and.push({ [f]: q.status } as Prisma.SubscriberWhereInput);
    }
    return and.length ? { AND: and } : {};
  }

  async listContacts(q: ContactsQueryDto) {
    const { page, limit, skip } = pageOf(q.page, q.limit);
    const where = this.contactWhere(q);
    const [data, total] = await Promise.all([
      this.prisma.subscriber.findMany({
        where,
        skip,
        take: limit,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      }),
      this.prisma.subscriber.count({ where }),
    ]);
    const flags = await this.consent.suppressionFlags(data);
    return {
      data: data.map((c) => ({
        ...c,
        suppressed: flags.get(c.id) ?? { email: false, whatsapp: false, sms: false },
      })),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  // Validates and normalises a contact. Throws a clear 400 for any invalid value.
  private cleanContact(dto: ContactInputDto) {
    const email = dto.email ? normalizeEmail(dto.email) : null;
    if (dto.email && !email)
      throw new BadRequestException('The primary email address is not valid');
    const extra: string[] = [];
    for (const raw of dto.extraEmails ?? []) {
      const e = normalizeEmail(raw);
      if (!e)
        throw new BadRequestException(
          `"${String(raw).slice(0, 60)}" is not a valid email address`,
        );
      if (e !== email && !extra.includes(e)) extra.push(e); // silently drop duplicates
    }
    const phone = dto.phone ? normalizePhone(dto.phone) : null;
    if (dto.phone && !phone)
      throw new BadRequestException('The phone number is not valid');
    if (!email && !phone)
      throw new BadRequestException(
        'Provide at least an email address or a phone number',
      );
    return {
      name: dto.name ? cleanCell(dto.name) || null : null,
      email,
      extraEmails: extra,
      phone,
    };
  }

  private async assertContactFree(
    email: string | null,
    extra: string[],
    phone: string | null,
    exceptId?: string,
  ) {
    const all = [email, ...extra].filter((e): e is string => !!e);
    const clash = await this.prisma.subscriber.findFirst({
      where: {
        id: exceptId ? { not: exceptId } : undefined,
        OR: [
          ...(all.length
            ? [{ email: { in: all } }, { extraEmails: { hasSome: all } }]
            : []),
          ...(phone ? [{ phone }] : []),
        ],
      },
      select: { id: true },
    });
    if (clash)
      throw new ConflictException(
        'Another contact already uses this email address or phone number',
      );
  }

  // PHASE 12B: `opts.source` lets the CSV import store source "import" (default stays "admin"). Nothing else changes:
  // consent is still only ever recorded when the DTO explicitly says so, which the CSV import never does.
  async createContact(dto: ContactInputDto, adminId?: string, opts?: { source?: 'admin' | 'import' }) {
    const c = this.cleanContact(dto);
    await this.assertContactFree(c.email, c.extraEmails, c.phone);
    // Consent is NEVER implied by an admin adding a contact: only an explicit statement with evidence records it.
    let consentData: Prisma.SubscriberCreateInput | Record<string, never> = {} as Record<string, never>;
    if (dto.marketingConsent === true) {
      const note = (dto.consentNote ?? '').trim();
      if (note.length < 5)
        throw new BadRequestException(
          'Describe how this person gave marketing consent (at least 5 characters)',
        );
      const emails = [c.email, ...c.extraEmails].filter((e): e is string => !!e);
      const [em, wa, sm] = await Promise.all([
        this.consent.suppressedSet('EMAIL', emails),
        this.consent.suppressedSet('WHATSAPP', c.phone ? [c.phone] : []),
        this.consent.suppressedSet('SMS', c.phone ? [c.phone] : []),
      ]);
      if (em.size || wa.size || sm.size)
        throw new ConflictException({
          code: 'SUPPRESSED',
          message:
            'This address or number unsubscribed earlier. Add the contact without consent, then use the re-consent action with evidence.',
        });
      consentData = {
        consentStatus: 'OPTED_IN',
        consentAt: new Date(),
        consentSource: 'admin_manual',
        consentNote: note.slice(0, 300),
        consentRecordedById: adminId ?? null,
      } as unknown as Prisma.SubscriberCreateInput;
    }
    const created = await this.prisma.subscriber.create({
      data: { ...c, source: opts?.source ?? 'admin', ...(consentData as object) },
    });
    if (dto.marketingConsent === true)
      await this.auditSafe({
        actorId: adminId ?? null,
        action: 'newsletter.consent.record',
        module: 'newsletter',
        entityId: created.id,
        before: { consentStatus: 'NONE' },
        after: { consentStatus: 'OPTED_IN', consentSource: 'admin_manual' },
      });
    return created;
  }

  async updateContact(id: string, dto: ContactInputDto, adminId?: string) {
    // Editing a contact must never change consent as a side effect.
    if (dto.marketingConsent !== undefined || dto.consentNote !== undefined)
      throw new BadRequestException(
        'Consent cannot be changed while editing a contact. Use the consent actions instead.',
      );
    const existing = await this.prisma.subscriber.findUnique({
      where: { id },
      select: { id: true, email: true, extraEmails: true, phone: true, consentStatus: true, consentSource: true },
    });
    if (!existing) throw new NotFoundException('Contact not found');
    const c = this.cleanContact(dto);
    await this.assertContactFree(c.email, c.extraEmails, c.phone, id);
    // A NEW address/number never inherits the consent recorded for the old one.
    const reset = freshConsentRequired(existing, c);
    const updated = await this.prisma.subscriber.update({
      where: { id },
      data: reset
        ? {
            ...c,
            consentStatus: 'NONE',
            consentAt: null,
            consentSource: 'address_changed',
            consentNote: ADDRESS_CHANGED_NOTE,
            consentTextVersion: null,
            consentRecordedById: null,
          }
        : c,
    });
    if (reset)
      await this.auditSafe({
        actorId: adminId ?? null,
        action: 'newsletter.consent.reset_address_changed',
        module: 'newsletter',
        entityId: id,
        before: { consentStatus: existing.consentStatus, consentSource: existing.consentSource },
        after: { consentStatus: 'NONE', consentSource: 'address_changed' },
      });
    // field NAMES only: never the personal values
    await this.auditSafe({
      actorId: adminId ?? null,
      action: 'newsletter.contact.update',
      module: 'newsletter',
      entityId: id,
      after: { fields: Object.keys(c).filter((k) => (c as Record<string, unknown>)[k] !== undefined) },
    });
    return updated;
  }

  async deleteContact(id: string, adminId?: string) {
    const existing = await this.prisma.subscriber.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!existing) throw new NotFoundException('Contact not found');
    const before = await this.prisma.subscriber.findUnique({
      where: { id },
      select: { consentStatus: true, consentSource: true },
    });
    await this.prisma.subscriber.delete({ where: { id } });
    // The opt-out list is keyed by address, so deleting a contact never lifts an unsubscribe.
    await this.auditSafe({
      actorId: adminId ?? null,
      action: 'newsletter.contact.delete',
      module: 'newsletter',
      entityId: id,
      // an explicit minimal object: privacy must not depend on what the query happened to return
      before: before ? { consentStatus: before.consentStatus, consentSource: before.consentSource } : null,
    });
    return { id };
  }

  // ---------------------------------------------------------------- purchasers

  private skuMatch(sku: string) {
    const s = sku.trim().toLowerCase();
    return Prisma.sql`(lower(oi."skuSnapshot") = ${s} OR lower(p.sku) = ${s} OR lower(pv.sku) = ${s})`;
  }

  private purchaseFrom() {
    return Prisma.sql`FROM orders o
      JOIN order_items oi ON oi."orderId" = o.id
      LEFT JOIN products p ON p.id = oi."productId"
      LEFT JOIN product_variations pv ON pv.id = oi."productVariationId"`;
  }

  /**
   * Customers (grouped by phone: guests have no account) who bought a product with this SKU in a
   * confirmed-or-later, non-cancelled/returned/refunded order. Server-side + paginated.
   */
  async listPurchasers(q: PurchasersQueryDto) {
    const { page, limit, skip } = pageOf(q.page, q.limit);
    const statuses = Prisma.join(
      PURCHASE_STATUSES.map((s) => Prisma.sql`${s}::"OrderStatus"`),
    );
    const where = Prisma.sql`WHERE o.status IN (${statuses}) AND ${this.skuMatch(q.sku)} ${this.storeFilter(q.storeId)}`;
    const [rows, count] = await Promise.all([
      this.prisma.$queryRaw<any[]>(Prisma.sql`
        SELECT o."customerPhone" AS phone,
               (array_agg(o."customerName" ORDER BY o."createdAt" DESC))[1] AS name,
               (array_agg(o."customerEmail" ORDER BY o."createdAt" DESC) FILTER (WHERE o."customerEmail" IS NOT NULL))[1] AS email,
               count(DISTINCT o.id)::int AS orders,
               sum(oi.quantity)::int AS quantity,
               max(o."createdAt") AS "lastOrderAt",
               (array_agg(o."orderNumber" ORDER BY o."createdAt" DESC))[1] AS "lastOrderNumber"
          ${this.purchaseFrom()} ${where}
         GROUP BY o."customerPhone"
         ORDER BY max(o."createdAt") DESC, o."customerPhone"
         LIMIT ${limit} OFFSET ${skip}`),
      this.prisma.$queryRaw<{ n: number }[]>(Prisma.sql`
        SELECT count(DISTINCT o."customerPhone")::int AS n ${this.purchaseFrom()} ${where}`),
    ]);
    const total = count[0]?.n ?? 0;
    // Having ordered is NOT consent. A purchaser is emailable only when a contact with that address has explicitly
    // opted in (and has not unsubscribed). One batched lookup for the page, no per-row queries.
    const ch = q.channel ?? 'EMAIL';
    const keyOf = (r: { email?: string | null; phone?: string | null }) =>
      ch === 'EMAIL' ? (r.email ? normalizeEmail(r.email) : null) : r.phone ? normalizePhone(r.phone) : null;
    const keys = rows.map(keyOf).filter((k): k is string => !!k);
    const [ids, suppressed] = await Promise.all([
      this.consentedSubscriberIds(ch, keys),
      this.consent.suppressedSet(ch, keys),
    ]);
    return {
      data: rows.map((r) => {
        const k = keyOf(r);
        const isSuppressed = !!k && suppressed.has(k);
        return {
          ...r,
          key: r.phone,
          consented: !!k && ids.has(k) && !isSuppressed,
          suppressed: isSuppressed,
        };
      }),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  /**
   * subscriber ids of OPT-IN contacts, keyed by e-mail or phone. Batched, chunked, and served by the unique indexes:
   * addresses are stored lower-case (normalised on every write; existing rows by the migration) and `keys` are
   * normalised the same way. A stored address that could not be lower-cased (collision) simply never matches (fail safe).
   */
  private async consentedSubscriberIds(
    channel: NewsletterChannel,
    keys: string[],
  ): Promise<Map<string, string>> {
    const unique = [...new Set(keys)];
    const out = new Map<string, string>();
    for (let i = 0; i < unique.length; i += 1000) {
      const chunk = unique.slice(i, i + 1000);
      const rows =
        channel === 'EMAIL'
          ? await this.prisma.$queryRaw<{ k: string; id: string }[]>(
              Prisma.sql`SELECT email AS k, id FROM subscribers WHERE "consentStatus" = 'OPTED_IN' AND email = ANY(${chunk}::text[])`,
            )
          : await this.prisma.$queryRaw<{ k: string; id: string }[]>(
              Prisma.sql`SELECT phone AS k, id FROM subscribers WHERE "consentStatus" = 'OPTED_IN' AND phone = ANY(${chunk}::text[])`,
            );
      for (const r of rows) out.set(r.k, r.id);
    }
    return out;
  }

  /** Optional shop filter: only customers who ordered from this shop (a campaign can target ONE shop's purchasers). */
  private storeFilter(storeId?: string) {
    return storeId ? Prisma.sql`AND o."storeId" = ${storeId}` : Prisma.empty;
  }

  private async purchaserTargets(
    a: NewsletterAudienceDto,
  ): Promise<Array<{ phone: string; name: string; email: string | null }>> {
    if (!a.sku)
      throw new BadRequestException('Enter a product SKU to find purchasers');
    const statuses = Prisma.join(
      PURCHASE_STATUSES.map((s) => Prisma.sql`${s}::"OrderStatus"`),
    );
    const keys = a.purchaserKeys?.length
      ? Prisma.sql`AND o."customerPhone" IN (${Prisma.join(a.purchaserKeys)})`
      : Prisma.empty;
    return this.prisma.$queryRaw<any[]>(Prisma.sql`
      SELECT o."customerPhone" AS phone,
             (array_agg(o."customerName" ORDER BY o."createdAt" DESC))[1] AS name,
             (array_agg(o."customerEmail" ORDER BY o."createdAt" DESC) FILTER (WHERE o."customerEmail" IS NOT NULL))[1] AS email
        ${this.purchaseFrom()}
       WHERE o.status IN (${statuses}) AND ${this.skuMatch(a.sku)} ${keys} ${this.storeFilter(a.storeId)}
       GROUP BY o."customerPhone"
       LIMIT ${MAX_RECIPIENTS + 1}`);
  }

  // ---------------------------------------------------------------- campaigns

  /**
   * Builds the recipient snapshot for a campaign. ONLY contacts with explicit marketing consent and no active
   * suppression are returned; everyone else is counted by reason so the admin can see exactly why the audience is
   * smaller than the list they started from. Used by campaign creation AND the dry-run preview, so the number the
   * admin sees is the number that will really be sent.
   */
  private async resolveAudience(dto: {
    channel: NewsletterChannel;
    emailMode?: 'primary' | 'all';
    audience: NewsletterAudienceDto;
  }): Promise<{ targets: Target[]; excluded: ExcludedCounts; summary?: Record<string, unknown> }> {
    const a = dto.audience;
    const ch = dto.channel;
    if (a.type === 'combined') return this.resolveCombined(dto);
    const out: Target[] = [];
    const seen = new Set<string>();
    const excluded: ExcludedCounts = { noConsent: 0, withdrawn: 0, suppressed: 0 };
    const legacySource: SourceType = a.type === 'purchasers' ? 'PURCHASER' : 'SUBSCRIBER';
    const add = (t: Target) => {
      if (seen.has(t.target)) return; // duplicate recipients are eliminated
      seen.add(t.target);
      const ref = legacySource === 'SUBSCRIBER' ? t.subscriberId : (t.phone ?? null);
      out.push({ ...t, sourceType: legacySource, sources: [{ type: legacySource, ref }], manualRecipientId: null });
    };

    if (a.type === 'purchasers') {
      if (!a.purchaserKeys?.length && !a.allMatching)
        throw new BadRequestException('Select at least one customer');
      const rows = await this.purchaserTargets(
        a.allMatching ? { ...a, purchaserKeys: undefined } : a,
      );
      const keyOf = (p: { email: string | null; phone: string }) =>
        ch === 'EMAIL' ? (p.email ? normalizeEmail(p.email) : null) : normalizePhone(p.phone);
      const keys = rows.map(keyOf).filter((k): k is string => !!k);
      const [ids, suppressed] = await Promise.all([
        this.consentedSubscriberIds(ch, keys),
        this.consent.suppressedSet(ch, keys),
      ]);
      for (const p of rows) {
        const phone = normalizePhone(p.phone);
        const email = p.email ? normalizeEmail(p.email) : null;
        const base = { email, phone, name: p.name };
        const t = keyOf(p);
        if (!t) {
          add({
            ...base,
            subscriberId: null,
            target: `skipped:${p.phone}`,
            skipReason: ch === 'EMAIL' ? 'No valid email address' : 'No valid phone number',
          });
          continue;
        }
        if (suppressed.has(t)) {
          excluded.suppressed++;
          continue;
        }
        const sid = ids.get(t);
        if (!sid) {
          excluded.noConsent++; // ordering is not consent
          continue;
        }
        add({ ...base, subscriberId: sid, target: t });
      }
      return { targets: out, excluded };
    }

    // contacts
    let where: Prisma.SubscriberWhereInput;
    if (a.allMatching) where = this.contactWhere(a);
    else if (a.contactIds?.length) where = { id: { in: a.contactIds } };
    else throw new BadRequestException('Select at least one contact');
    // the consent filter is applied IN the query so MAX_RECIPIENTS limits eligible people, not the whole table
    const [contacts, notOpted] = await Promise.all([
      this.prisma.subscriber.findMany({
        where: { AND: [where, { consentStatus: 'OPTED_IN' }] },
        take: MAX_RECIPIENTS + 1,
        orderBy: { id: 'asc' },
        select: { id: true, email: true, extraEmails: true, phone: true, name: true, consentStatus: true },
      }),
      this.prisma.subscriber.groupBy({
        by: ['consentStatus'],
        where: { AND: [where, { consentStatus: { not: 'OPTED_IN' } }] },
        _count: { _all: true },
      }),
    ]);
    for (const g of notOpted) {
      if (g.consentStatus === 'WITHDRAWN') excluded.withdrawn += g._count._all;
      else excluded.noConsent += g._count._all;
    }
    const emailMode = dto.emailMode ?? 'primary';
    const addrs = contacts
      .flatMap((c) =>
        ch === 'EMAIL'
          ? (emailMode === 'all' ? [c.email, ...c.extraEmails] : [c.email]).map((e) => (e ? normalizeEmail(e) : null))
          : [c.phone ? normalizePhone(c.phone) : null],
      )
      .filter((x): x is string => !!x);
    const suppressed = await this.consent.suppressedSet(ch, addrs);
    for (const c of contacts) {
      const r = targetsForContact(c, ch, emailMode, suppressed, { email: normalizeEmail, phone: normalizePhone });
      r.targets.forEach(add);
      excluded.noConsent += r.excluded.noConsent ?? 0;
      excluded.withdrawn += r.excluded.withdrawn ?? 0;
      excluded.suppressed += r.excluded.suppressed ?? 0;
    }
    return { targets: out, excluded };
  }

  /**
   * COMBINED AUDIENCE: loads the candidates of every selected source (each bounded), merges them into ONE recipient per
   * normalised address (audience.merge.ts) and returns eligible targets AND explainable excluded rows. Consent rules:
   * only an opted-in subscriber, or a manual entry with recorded consent, makes an address eligible; customers and
   * purchasers are eligible only through an opted-in subscriber with the same address; suppression always wins.
   */
  private async resolveCombined(dto: {
    channel: NewsletterChannel;
    emailMode?: 'primary' | 'all';
    audience: NewsletterAudienceDto;
  }): Promise<{ targets: Target[]; excluded: ExcludedCounts; summary: Record<string, unknown> }> {
    const ch = dto.channel;
    const src = dto.audience.sources ?? {};
    if (!src.subscribers && !src.manual && !src.customers && !src.purchasers)
      throw new BadRequestException('Select at least one recipient source');
    if (ch !== 'EMAIL' && (src.manual || src.customers))
      throw new BadRequestException('Manual Bulk Email and Customers are e-mail sources; use e-mail for this campaign');
    const cands: Candidate[] = [];
    const extra: Partial<Record<ExclusionKind, number>> = {};
    const bump = (k: ExclusionKind, n = 1) => (extra[k] = (extra[k] ?? 0) + n);
    const keyOfEmail = (e: string | null | undefined) => (e ? normalizeEmail(e) : null);

    // ---- 1. Subscribers
    if (src.subscribers) {
      const a = src.subscribers;
      let where: Prisma.SubscriberWhereInput;
      if (a.allMatching) where = this.contactWhere(a);
      else if (a.contactIds?.length) where = { id: { in: a.contactIds } };
      else throw new BadRequestException('Select at least one contact or choose all matching');
      const explicit = !a.allMatching;
      const [contacts, notOpted] = await Promise.all([
        this.prisma.subscriber.findMany({
          where: explicit ? where : { AND: [where, { consentStatus: 'OPTED_IN' }] },
          take: MAX_RECIPIENTS + 1,
          orderBy: { id: 'asc' },
          select: { id: true, email: true, extraEmails: true, phone: true, name: true, consentStatus: true },
        }),
        explicit
          ? Promise.resolve([] as Array<{ consentStatus: string; _count: { _all: number } }>)
          : this.prisma.subscriber.groupBy({ by: ['consentStatus'], where: { AND: [where, { consentStatus: { not: 'OPTED_IN' } }] }, _count: { _all: true } }),
      ]);
      // not loaded as rows (a huge "all matching" selection): only counted, with the reason
      for (const g of notOpted) bump(g.consentStatus === 'WITHDRAWN' ? 'withdrawn' : 'noConsent', g._count._all);
      const emailMode = dto.emailMode ?? 'primary';
      const addrsOf = (c: (typeof contacts)[number]): string[] =>
        ch === 'EMAIL'
          ? (emailMode === 'all' ? [c.email, ...c.extraEmails] : [c.email]).map(keyOfEmail).filter((x): x is string => !!x)
          : [c.phone ? normalizePhone(c.phone) : null].filter((x): x is string => !!x);
      const suppressed = await this.consent.suppressedSet(ch, contacts.flatMap(addrsOf));
      for (const c of contacts) {
        const addrs = addrsOf(c);
        const base = { email: c.email ? keyOfEmail(c.email) : null, phone: c.phone ? normalizePhone(c.phone) : null, name: c.name, sourceType: 'SUBSCRIBER' as const, ref: c.id, subscriberId: c.id, manualRecipientId: null };
        if (addrs.length === 0) {
          cands.push({ ...base, target: `skipped:subscriber:${c.id}`, eligible: false, kind: 'invalid', reason: ch === 'EMAIL' ? 'No valid email address' : 'No valid phone number' });
          continue;
        }
        for (const addr of addrs) {
          const isSup = suppressed.has(addr);
          const ok = c.consentStatus === 'OPTED_IN' && !isSup;
          cands.push({
            ...base, target: addr, eligible: ok, suppressed: isSup,
            kind: ok ? undefined : isSup ? 'suppressed' : c.consentStatus === 'WITHDRAWN' ? 'withdrawn' : 'noConsent',
            reason: ok ? undefined : isSup ? EXPLICIT_REASON.suppressed : c.consentStatus === 'WITHDRAWN' ? EXPLICIT_REASON.withdrawn : EXPLICIT_REASON.noConsent,
          });
        }
      }
    }

    // ---- 2. Manual Bulk Email (own consent evidence; separate table)
    if (src.manual) {
      const a = src.manual;
      let where: Prisma.NewsletterManualRecipientWhereInput;
      if (a.allMatching) where = this.manualWhere(a);
      else if (a.ids?.length) where = { id: { in: a.ids } };
      else throw new BadRequestException('Select at least one manual recipient or choose all matching');
      const rows = await this.prisma.newsletterManualRecipient.findMany({
        where, take: MAX_RECIPIENTS + 1, orderBy: { id: 'asc' },
        select: { id: true, normalizedEmail: true, name: true, consentStatus: true },
      });
      const suppressed = await this.consent.suppressedSet('EMAIL', rows.map((r) => r.normalizedEmail));
      for (const m of rows) {
        const isSup = suppressed.has(m.normalizedEmail);
        const ok = m.consentStatus === 'OPTED_IN' && !isSup;
        cands.push({
          target: m.normalizedEmail, email: m.normalizedEmail, phone: null, name: m.name, sourceType: 'MANUAL', ref: m.id,
          subscriberId: null, manualRecipientId: m.id, eligible: ok, suppressed: isSup,
          kind: ok ? undefined : isSup ? 'suppressed' : m.consentStatus === 'WITHDRAWN' ? 'withdrawn' : 'noConsent',
          reason: ok ? undefined : isSup ? EXPLICIT_REASON.suppressed : m.consentStatus === 'WITHDRAWN' ? EXPLICIT_REASON.withdrawn : 'No marketing consent recorded for this manual entry (adding an address is not consent)',
        });
      }
    }

    // ---- 3. Customers (User role CUSTOMER). Customer status is NOT consent: eligible only through an opted-in subscriber.
    if (src.customers) {
      const a = src.customers;
      let where: Prisma.UserWhereInput;
      if (a.allMatching) where = this.customerWhere(a.search);
      else if (a.ids?.length) where = { role: 'CUSTOMER', id: { in: a.ids } };
      else throw new BadRequestException('Select at least one customer or choose all matching');
      const users = await this.prisma.user.findMany({
        where, take: MAX_RECIPIENTS + 1, orderBy: { id: 'asc' },
        select: { id: true, name: true, email: true, phone: true, isActive: true },
      });
      const keys = users.map((u) => keyOfEmail(u.email)).filter((x): x is string => !!x);
      const [ids, suppressed] = await Promise.all([this.consentedSubscriberIds('EMAIL', keys), this.consent.suppressedSet('EMAIL', keys)]);
      for (const u of users) {
        const k = keyOfEmail(u.email);
        const base = { email: k, phone: u.phone ? normalizePhone(u.phone) : null, name: u.name, sourceType: 'CUSTOMER' as const, ref: u.id, manualRecipientId: null };
        if (!k) { cands.push({ ...base, target: `skipped:customer:${u.id}`, subscriberId: null, eligible: false, kind: 'invalid', reason: 'No valid email address' }); continue; }
        const isSup = suppressed.has(k);
        const sid = ids.get(k) ?? null;
        const ok = !!sid && !isSup && u.isActive;
        cands.push({
          ...base, target: k, subscriberId: sid, eligible: ok, suppressed: isSup,
          kind: ok ? undefined : isSup ? 'suppressed' : !u.isActive ? 'inactive' : 'noConsent',
          reason: ok ? undefined : isSup ? EXPLICIT_REASON.suppressed : !u.isActive ? EXPLICIT_REASON.inactive : 'No marketing consent (being a customer is not consent)',
        });
      }
    }

    // ---- 4. Order-confirmed customers (SKU search). Ordering is NOT consent.
    if (src.purchasers) {
      const a = src.purchasers;
      if (!a.purchaserKeys?.length && !a.allMatching) throw new BadRequestException('Select at least one purchaser or choose all matching');
      const rows = await this.purchaserTargets({ type: 'purchasers', sku: a.sku, storeId: a.storeId, purchaserKeys: a.allMatching ? undefined : a.purchaserKeys } as NewsletterAudienceDto);
      const keyOf = (p: { email: string | null; phone: string }) => (ch === 'EMAIL' ? (p.email ? normalizeEmail(p.email) : null) : normalizePhone(p.phone));
      const keys = rows.map(keyOf).filter((x): x is string => !!x);
      const [ids, suppressed] = await Promise.all([this.consentedSubscriberIds(ch, keys), this.consent.suppressedSet(ch, keys)]);
      for (const p of rows) {
        const k = keyOf(p);
        const base = { email: p.email ? normalizeEmail(p.email) : null, phone: normalizePhone(p.phone), name: p.name, sourceType: 'PURCHASER' as const, ref: p.phone, manualRecipientId: null };
        if (!k) { cands.push({ ...base, target: `skipped:purchaser:${p.phone}`, subscriberId: null, eligible: false, kind: 'invalid', reason: ch === 'EMAIL' ? 'No valid email address' : 'No valid phone number' }); continue; }
        const isSup = suppressed.has(k);
        const sid = ids.get(k) ?? null;
        const ok = !!sid && !isSup;
        cands.push({
          ...base, target: k, subscriberId: sid, eligible: ok, suppressed: isSup,
          kind: ok ? undefined : isSup ? 'suppressed' : 'noConsent',
          reason: ok ? undefined : isSup ? EXPLICIT_REASON.suppressed : 'No marketing consent (ordering is not consent)',
        });
      }
    }

    if (cands.length > MAX_RECIPIENTS * 2)
      throw new BadRequestException(`The selection is too large; narrow it (at most ${MAX_RECIPIENTS} eligible recipients per campaign)`);
    const { merged, duplicates } = mergeCandidates(cands);
    const sum = summarize(cands, merged, duplicates, extra);
    const targets: Target[] = merged.map((m) => ({
      target: m.target, email: m.email, phone: m.phone, name: m.name, subscriberId: m.subscriberId,
      manualRecipientId: m.manualRecipientId, sourceType: m.sourceType, sources: m.sources,
      ...(m.eligible ? {} : { skipReason: m.reason ?? EXPLICIT_REASON[m.kind ?? 'noConsent'], excludeStatus: m.kind === 'invalid' ? ('SKIPPED' as const) : ('SUPPRESSED' as const) }),
    }));
    return {
      targets,
      excluded: { noConsent: sum.excluded.noConsent + sum.excluded.inactive, withdrawn: sum.excluded.withdrawn, suppressed: sum.excluded.suppressed },
      summary: { type: 'combined', ...sum },
    };
  }

  private manualWhere(q: { search?: string; consent?: 'NONE' | 'OPTED_IN' | 'WITHDRAWN' }): Prisma.NewsletterManualRecipientWhereInput {
    const and: Prisma.NewsletterManualRecipientWhereInput[] = [];
    if (q.consent) and.push({ consentStatus: q.consent });
    if (q.search) {
      const c = { contains: q.search, mode: 'insensitive' as const };
      and.push({ OR: [{ email: c }, { name: c }, { notes: c }, { sourceLabel: c }] });
    }
    return and.length ? { AND: and } : {};
  }

  private customerWhere(search?: string): Prisma.UserWhereInput {
    const q = search?.trim();
    return {
      role: 'CUSTOMER',
      ...(q && { OR: [{ name: { contains: q, mode: 'insensitive' } }, { email: { contains: q, mode: 'insensitive' } }, { phone: { contains: q, mode: 'insensitive' } }] }),
    };
  }

  /**
   * CUSTOMERS source: User accounts with role CUSTOMER, searched server-side (paged). Each row says whether it is
   * emailable for marketing and why not (customer status is never consent). One batched consent + suppression lookup.
   */
  async listCustomers(q: CustomersQueryDto) {
    const { page, limit, skip } = pageOf(q.page, q.limit);
    const where = this.customerWhere(q.search);
    const [rows, total] = await Promise.all([
      this.prisma.user.findMany({
        where, skip, take: limit, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        select: { id: true, name: true, email: true, phone: true, isActive: true, createdAt: true },
      }),
      this.prisma.user.count({ where }),
    ]);
    const keys = rows.map((u) => (u.email ? normalizeEmail(u.email) : null)).filter((x): x is string => !!x);
    const [ids, suppressed] = await Promise.all([this.consentedSubscriberIds('EMAIL', keys), this.consent.suppressedSet('EMAIL', keys)]);
    return {
      data: rows.map((u) => {
        const k = u.email ? normalizeEmail(u.email) : null;
        const isSup = !!k && suppressed.has(k);
        const consented = !!k && ids.has(k);
        const reason = !k ? 'No valid email address' : isSup ? EXPLICIT_REASON.suppressed : !u.isActive ? EXPLICIT_REASON.inactive : !consented ? 'No marketing consent (being a customer is not consent)' : null;
        return { ...u, key: u.id, emailable: reason === null, suppressed: isSup, reason };
      }),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  private noRecipientsMessage(ex: ExcludedCounts): string {
    const parts: string[] = [];
    if (ex.noConsent) parts.push(`${ex.noConsent} without marketing consent`);
    if (ex.withdrawn) parts.push(`${ex.withdrawn} who withdrew consent`);
    if (ex.suppressed) parts.push(`${ex.suppressed} unsubscribed or suppressed`);
    return `No eligible recipients matched the selection${parts.length ? ` (excluded: ${parts.join(', ')})` : ''}`;
  }

  /** Dry run: exactly who WOULD receive the campaign and why others are excluded. Writes nothing. */
  async previewAudience(dto: AudiencePreviewDto) {
    const { targets, excluded, summary } = await this.resolveAudience(dto);
    const skipped = targets.filter((t) => t.skipReason && (t.excludeStatus ?? 'SKIPPED') === 'SKIPPED').length;
    const eligible = targets.filter((t) => !t.skipReason).length;
    return {
      eligible,
      skippedInvalid: skipped,
      excluded,
      overLimit: (summary ? eligible : targets.length) > MAX_RECIPIENTS,
      limit: MAX_RECIPIENTS,
      // combined audiences: per-source counts, duplicates removed and WHY recipients are excluded (first 100)
      ...(summary
        ? {
            summary,
            excludedSample: targets
              .filter((t) => t.skipReason)
              .slice(0, 100)
              .map((t) => ({ email: t.email, phone: t.phone, name: t.name, sourceType: t.sourceType, sources: t.sources, reason: t.skipReason })),
          }
        : {}),
    };
  }

  /** Pure (no DB): the exact content createCampaign would store, for the composer's preview. */
  previewContent(channel: 'EMAIL' | 'WHATSAPP' | 'SMS', body: string) {
    if (channel === 'EMAIL') {
      const html = sanitizeEmailHtml(body);
      return {
        channel,
        html,
        text: htmlToEmailText(html),
        blank: isBlankEmailHtml(html),
      };
    }
    const text = htmlToPlainText(body).slice(0, 1000);
    return { channel, html: null, text, blank: text.length < 2 };
  }

  async createCampaign(dto: CreateNewsletterCampaignDto, adminId?: string) {
    // The server never trusts the editor: EMAIL bodies are sanitised to an email-safe allow-list, WhatsApp/SMS
    // bodies are stored as plain text. Done before the duplicate checks so they compare what is really sent.
    dto = {
      ...dto,
      body:
        dto.channel === 'EMAIL'
          ? sanitizeEmailHtml(dto.body)
          : htmlToPlainText(dto.body).slice(0, 1000),
    };
    if (
      dto.channel === 'EMAIL' ? isBlankEmailHtml(dto.body) : dto.body.length < 2
    ) {
      throw new BadRequestException('The message is empty');
    }

    // duplicate-send protection #1: the same send action (same key) returns the same campaign
    const prior = await this.prisma.newsletterCampaign.findUnique({
      where: { idempotencyKey: dto.idempotencyKey },
    });
    if (prior) return prior;

    // duplicate-send protection #1b: the SAME message on the SAME channel was created in the last 10
    // minutes. That is almost always an accidental second send; the admin must confirm it explicitly.
    if (!dto.confirmDuplicate) {
      const recent = await this.prisma.newsletterCampaign.findFirst({
        where: {
          channel: dto.channel,
          subject: dto.subject?.trim() ?? '',
          body: dto.body,
          createdAt: { gte: new Date(Date.now() - 10 * 60 * 1000) },
        },
        select: { id: true, createdAt: true },
      });
      if (recent) {
        throw new ConflictException({
          code: 'DUPLICATE_RECENT_CAMPAIGN',
          message:
            'The same message was already sent on this channel in the last 10 minutes. Send it again only if you really mean to.',
          campaignId: recent.id,
        });
      }
    }

    if (dto.channel === 'EMAIL' && !dto.subject?.trim())
      throw new BadRequestException('A subject is required for email');
    if (!this.messaging.isConfigured(dto.channel)) {
      // Refuse up front instead of creating a campaign that can only fail.
      throw new BadRequestException(
        this.messaging.notConfiguredReason(dto.channel),
      );
    }
    if (dto.channel === 'EMAIL') {
      // A marketing email without a working unsubscribe link is never created, let alone sent.
      const problem = this.consent.unsubscribeProblem();
      if (problem)
        throw new BadRequestException(
          `Marketing email needs a working unsubscribe link, but it is not configured: ${problem}`,
        );
    }
    const { targets, excluded, summary } = await this.resolveAudience(dto);
    if (targets.length === 0)
      throw new BadRequestException(this.noRecipientsMessage(excluded));
    const sendable = targets.filter((t) => !t.skipReason).length;
    const combined = dto.audience.type === 'combined';
    // a combined selection that leaves nobody eligible is refused with the reasons (excluded rows are not a campaign)
    if (combined && sendable === 0)
      throw new BadRequestException(this.noRecipientsMessage(excluded));
    if ((combined ? sendable : targets.length) > MAX_RECIPIENTS)
      throw new BadRequestException(
        `A campaign can have at most ${MAX_RECIPIENTS} recipients; narrow the selection`,
      );
    const skippedCount = targets.filter((t) => t.skipReason && (t.excludeStatus ?? 'SKIPPED') === 'SKIPPED').length;

    let campaign;
    try {
      campaign = await this.prisma.$transaction(async (tx) => {
        const c = await tx.newsletterCampaign.create({
          data: {
            channel: dto.channel,
            subject: dto.subject?.trim() ?? '',
            body: dto.body,
            idempotencyKey: dto.idempotencyKey,
            createdById: adminId ?? null,
            totalRecipients: targets.length,
            status: sendable > 0 ? 'PROCESSING' : 'COMPLETED_WITH_ERRORS',
            completedAt: sendable > 0 ? null : new Date(),
            failedCount: skippedCount,
            audienceSummary: (summary ?? { type: dto.audience.type, excluded }) as unknown as Prisma.InputJsonValue,
          },
        });
        await tx.newsletterRecipient.createMany({
          data: targets.map((t) => ({
            campaignId: c.id,
            target: t.target,
            email: t.email,
            phone: t.phone,
            name: t.name,
            subscriberId: t.subscriberId,
            status: t.skipReason ? (t.excludeStatus ?? ('SKIPPED' as const)) : ('PENDING' as const),
            failureReason: t.skipReason ?? null,
            sourceType: t.sourceType ?? null,
            sources: t.sources ? (t.sources as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
            manualRecipientId: t.manualRecipientId ?? null,
          })),
        });
        // Durable history: one SELECTED / EXCLUDED event per recipient (ids only; no addresses, no content).
        const created = await tx.newsletterRecipient.findMany({
          where: { campaignId: c.id },
          select: { id: true, status: true, failureReason: true, sourceType: true },
        });
        for (let i = 0; i < created.length; i += 1000) {
          await tx.newsletterRecipientEvent.createMany({
            data: created.slice(i, i + 1000).map((r) => ({
              campaignId: c.id,
              recipientId: r.id,
              type: r.status === 'PENDING' ? 'SELECTED' : 'EXCLUDED',
              fromStatus: null,
              toStatus: r.status,
              reason: r.failureReason ? r.failureReason.slice(0, 300) : null,
              actorId: adminId ?? null,
              sourceType: r.sourceType ?? null,
            })),
          });
        }
        const ids = targets
          .filter((t) => !t.skipReason && t.subscriberId)
          .map((t) => t.subscriberId as string);
        if (ids.length) {
          const f =
            dto.channel === 'EMAIL'
              ? 'email'
              : dto.channel === 'WHATSAPP'
                ? 'whatsapp'
                : 'sms';
          await tx.subscriber.updateMany({
            where: { id: { in: ids } },
            data: {
              [`${f}Status`]: 'PENDING',
              [`${f}StatusAt`]: new Date(),
              [`${f}Error`]: null,
            } as Prisma.SubscriberUpdateManyMutationInput,
          });
        }
        return c;
      }, { timeout: 60_000, maxWait: 10_000 }); // up to 5000 recipients + their SELECTED events
    } catch (err) {
      // duplicate-send protection #2: a concurrent identical request lost the unique-key race
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        const again = await this.prisma.newsletterCampaign.findUnique({
          where: { idempotencyKey: dto.idempotencyKey },
        });
        if (again) return again;
      }
      throw err;
    }
    await this.auditSafe({
      actorId: adminId ?? null,
      action: 'newsletter.campaign.create',
      module: 'newsletter',
      entityId: campaign.id,
      after: { channel: dto.channel, totalRecipients: targets.length, excluded, audienceType: dto.audience.type },
    });
    this.dispatcher.kick();
    return { ...campaign, excluded };
  }

  /** A retry (bulk or single) may only start when the channel can really send and marketing mail has a working unsubscribe. */
  private assertRetryPreflight(c: { channel: NewsletterChannel }) {
    if (!this.messaging.isConfigured(c.channel))
      throw new BadRequestException(this.messaging.notConfiguredReason(c.channel));
    if (c.channel === 'EMAIL') {
      const problem = this.consent.unsubscribeProblem();
      if (problem)
        throw new BadRequestException(
          `Marketing email needs a working unsubscribe link, but it is not configured: ${problem}`,
        );
    }
  }

  /**
   * Re-queues FAILED recipients (never SENT ones, so nobody gets a message twice).
   * `includeUnknown` is NOT reachable over HTTP: the admin endpoint never passes it. Recipients whose outcome is
   * unknown are handled one by one through `resolveUnknownOutcome`, which demands evidence and an explicit
   * duplicate-risk confirmation. Every retry writes one append-only event per row (with the actor) and one audit entry.
   */
  async retryFailed(campaignId: string, includeUnknown = false, actorId?: string | null) {
    const c = await this.findOne(campaignId);
    this.assertRetryPreflight(c);
    // By default only messages that were DEFINITELY not sent. "Outcome unknown" ones may already have
    // reached the recipient, so they are re-sent only when explicitly asked for (internal use only, see above).
    const where = { campaignId, status: 'FAILED' as const, ...(includeUnknown ? {} : { outcomeUnknown: false }) };
    // The state change and its history are one transaction. Each retried row starts a NEW claim generation.
    const res = await this.prisma.$transaction(async (tx) => {
      const before = await tx.newsletterRecipient.findMany({
        where,
        select: { id: true, outcomeUnknown: true, sourceType: true },
        take: MAX_RECIPIENTS + 1,
      });
      const upd = await tx.newsletterRecipient.updateMany({
        where: { ...where, id: { in: before.map((b) => b.id) } },
        data: {
          status: 'PENDING',
          attempts: 0,
          nextAttemptAt: null,
          lockedAt: null,
          // a retry starts a NEW claim generation: no old token may ever match again
          claimToken: null,
          handoffAt: null,
          outcomeUnknown: false,
        },
      });
      let events = 0;
      if (upd.count > 0) {
        // Only rows that really moved get an event: a row that another admin resolved between the read and the
        // update (no longer FAILED) is excluded by re-reading its state here.
        const moved = new Set(
          (
            await tx.newsletterRecipient.findMany({
              where: { id: { in: before.map((b) => b.id) }, campaignId, status: 'PENDING', attempts: 0, claimToken: null },
              select: { id: true },
            })
          ).map((m: { id: string }) => m.id),
        );
        const rows = before.filter((b) => moved.has(b.id));
        events = rows.length;
        for (let i = 0; i < rows.length; i += 1000)
          await tx.newsletterRecipientEvent.createMany({
            data: rows.slice(i, i + 1000).map((r) => ({
              campaignId, recipientId: r.id, type: 'RETRIED', fromStatus: 'FAILED', toStatus: 'PENDING',
              reason: r.outcomeUnknown ? 'Admin retried a recipient whose outcome was unknown (may duplicate)' : 'Admin retried a failed recipient',
              actorId: actorId ?? null, sourceType: r.sourceType ?? null,
            })),
          });
      }
      return { count: upd.count, events };
    });
    if (res.count > 0) {
      // a paused campaign stays paused: the recipients are queued and go out when it is resumed
      await this.prisma.newsletterCampaign.updateMany({
        where: { id: campaignId, status: { not: 'PAUSED' } },
        data: { status: 'PROCESSING', completedAt: null },
      });
      await this.auditSafe({
        actorId: actorId ?? null, action: 'newsletter.campaign.retry_failed', module: 'newsletter', entityId: campaignId,
        after: { requeued: res.count, includeUnknown },
      });
      this.dispatcher.kick();
    }
    return { requeued: res.count };
  }

  /**
   * UNKNOWN-OUTCOME RESOLUTION (administrator, per recipient). The provider MAY have accepted the message but we never
   * saw the answer. Nothing is assumed either way; the admin decides from evidence (provider log, mailbox, bounce):
   *   CONFIRMED_SENT      -> SENT (accepted). Never retried; nobody gets it twice.
   *   CONFIRMED_NOT_SENT  -> FAILED, outcome known. Now an ordinary failed recipient (normal retry applies).
   *   RETRY_AT_OWN_RISK   -> PENDING again WITHOUT evidence: may DUPLICATE the message. Needs confirmDuplicateRisk = true.
   * Safety: the row must still be FAILED + outcomeUnknown, with no claim token (nobody owns it); the compare-and-set is
   * one conditional UPDATE, so two admins / a stale screen cannot both win; `expectedEventId` must equal the recipient's
   * latest history event (stale screen -> 409). State change and its append-only event commit together.
   * A single call never touches more than one recipient.
   */
  async resolveUnknownOutcome(
    campaignId: string,
    recipientId: string,
    input: { decision: UnknownDecision; reason: string; expectedEventId: string; confirmDuplicateRisk?: boolean; providerMessageId?: string },
    actorId: string | null,
  ) {
    if (!actorId) throw new ForbiddenException('An authenticated administrator is required');
    const reason = (input.reason ?? '').trim();
    if (reason.length < 10) throw new BadRequestException('Explain the evidence for this decision (at least 10 characters)');
    if (!/^\d{1,18}$/.test(input.expectedEventId ?? '')) throw new BadRequestException('expectedEventId is required');
    if (!['CONFIRMED_SENT', 'CONFIRMED_NOT_SENT', 'RETRY_AT_OWN_RISK'].includes(input.decision))
      throw new BadRequestException('Unknown decision');
    if (input.decision === 'RETRY_AT_OWN_RISK' && input.confirmDuplicateRisk !== true)
      throw new BadRequestException('Retrying an unknown outcome can send the message twice: confirmDuplicateRisk must be true');
    const c = await this.findOne(campaignId);
    if (input.decision === 'RETRY_AT_OWN_RISK') this.assertRetryPreflight(c);

    const outcome = await this.prisma.$transaction(async (tx) => {
      const row = await tx.newsletterRecipient.findFirst({
        where: { id: recipientId, campaignId },
        select: { id: true, status: true, outcomeUnknown: true, claimToken: true, attempts: true, sourceType: true },
      });
      if (!row) throw new NotFoundException('Recipient not found in this campaign');
      if (row.status !== 'FAILED' || !row.outcomeUnknown)
        throw new ConflictException('This recipient is no longer in the unknown-outcome state (it was changed meanwhile). Reload.');
      if (row.claimToken) throw new ConflictException('This recipient is currently owned by a sending worker and cannot be resolved');
      const last = await tx.newsletterRecipientEvent.findFirst({ where: { recipientId }, orderBy: { id: 'desc' }, select: { id: true } });
      if (!last || String(last.id) !== input.expectedEventId)
        throw new ConflictException('This recipient changed since you opened it. Reload and review the history again.');

      const common = { lockedAt: null, claimToken: null, handoffAt: null, outcomeUnknown: false };
      let data: Prisma.NewsletterRecipientUpdateManyMutationInput & { claimToken?: null };
      let type: 'RESOLVED_SENT' | 'RESOLVED_NOT_SENT' | 'RETRIED';
      let toStatus: 'SENT' | 'FAILED' | 'PENDING';
      let label: string;
      if (input.decision === 'CONFIRMED_SENT') {
        type = 'RESOLVED_SENT'; toStatus = 'SENT'; label = 'Confirmed sent/accepted';
        // no delivery time is invented: sentAt stays empty, the event carries the time of the decision
        data = { ...common, status: 'SENT', failureReason: null, providerMessageId: input.providerMessageId?.trim().slice(0, 200) || null };
      } else if (input.decision === 'CONFIRMED_NOT_SENT') {
        type = 'RESOLVED_NOT_SENT'; toStatus = 'FAILED'; label = 'Confirmed NOT sent';
        data = { ...common, status: 'FAILED', failureReason: 'Confirmed not sent by an administrator (see history). Safe to retry.' };
      } else {
        type = 'RETRIED'; toStatus = 'PENDING'; label = 'Retry WITHOUT evidence (duplicate risk confirmed)';
        data = { ...common, status: 'PENDING', attempts: 0, nextAttemptAt: null, failureReason: null };
      }
      // compare-and-set: succeeds for exactly one caller
      const upd = await tx.newsletterRecipient.updateMany({
        where: { id: recipientId, campaignId, status: 'FAILED', outcomeUnknown: true, claimToken: null },
        data,
      });
      if (upd.count !== 1) throw new ConflictException('Another administrator or worker changed this recipient first. Reload.');
      const ev = await tx.newsletterRecipientEvent.create({
        data: {
          campaignId, recipientId, type, fromStatus: 'FAILED', toStatus, attempt: row.attempts,
          reason: `${label} [previous state: UNKNOWN_OUTCOME]: ${reason}`.slice(0, 500),
          providerMessageId: type === 'RESOLVED_SENT' ? (input.providerMessageId?.trim().slice(0, 200) || null) : null,
          actorId, sourceType: row.sourceType ?? null,
        },
      });
      return { type, toStatus, eventId: String(ev.id) };
    });
    await this.auditSafe({
      actorId, action: `newsletter.recipient.unknown_outcome.${outcome.type.toLowerCase()}`, module: 'newsletter', entityId: recipientId,
      before: { status: 'FAILED', outcomeUnknown: true },
      after: { status: outcome.toStatus, decision: input.decision, campaignId, duplicateRiskConfirmed: input.decision === 'RETRY_AT_OWN_RISK' },
    });
    if (outcome.toStatus === 'PENDING') {
      await this.prisma.newsletterCampaign.updateMany({
        where: { id: campaignId, status: { not: 'PAUSED' } },
        data: { status: 'PROCESSING', completedAt: null },
      });
      this.dispatcher.kick();
    } else {
      await this.dispatcher.refreshCampaigns([campaignId]); // counters recomputed from the rows
    }
    return { ok: true as const, decision: input.decision, status: outcome.toStatus, eventId: outcome.eventId };
  }

  /** Pause: no PENDING recipient of this campaign is claimed until it is resumed. Idempotent. */
  async pauseCampaign(id: string, adminId?: string) {
    const c = await this.findOne(id);
    if (c.status === 'PAUSED') return { status: 'PAUSED' as const };
    const r = await this.prisma.newsletterCampaign.updateMany({
      where: { id, status: 'PROCESSING' },
      data: { status: 'PAUSED', pausedAt: new Date() },
    });
    if (r.count === 0)
      throw new ConflictException(
        `Only a running campaign can be paused (this one is ${c.status})`,
      );
    await this.auditSafe({ actorId: adminId ?? null, action: 'newsletter.campaign.pause', module: 'newsletter', entityId: id });
    return { status: 'PAUSED' as const };
  }

  async resumeCampaign(id: string, adminId?: string) {
    const c = await this.findOne(id);
    if (c.status === 'PROCESSING') return { status: 'PROCESSING' as const };
    const r = await this.prisma.newsletterCampaign.updateMany({
      where: { id, status: 'PAUSED' },
      data: { status: 'PROCESSING', pausedAt: null },
    });
    if (r.count === 0)
      throw new ConflictException(
        `Only a paused campaign can be resumed (this one is ${c.status})`,
      );
    // if nothing is left to send, this settles the campaign instead of leaving it "processing" forever
    await this.dispatcher.refreshCampaigns([id]);
    await this.auditSafe({ actorId: adminId ?? null, action: 'newsletter.campaign.resume', module: 'newsletter', entityId: id });
    this.dispatcher.kick();
    return { status: (await this.findOne(id)).status };
  }

  async findAll(params?: { page?: number; limit?: number }) {
    const { page, limit, skip } = pageOf(params?.page, params?.limit);
    const [data, total] = await Promise.all([
      this.prisma.newsletterCampaign.findMany({
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.newsletterCampaign.count(),
    ]);
    return {
      data,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  async findOne(id: string) {
    const campaign = await this.prisma.newsletterCampaign.findUnique({
      where: { id },
    });
    if (!campaign) throw new NotFoundException('Campaign not found');
    return campaign;
  }

  /** Authoritative live counters from the recipient rows (2 indexed queries). Used by details() AND the SSE stream. */
  async countersFor(campaignId: string) {
    const [groups, retry] = await Promise.all([
      this.prisma.newsletterRecipient.groupBy({ by: ['status', 'outcomeUnknown'], where: { campaignId }, _count: { _all: true } }),
      this.prisma.newsletterRecipient.count({ where: { campaignId, status: 'PENDING', nextAttemptAt: { not: null } } }),
    ]);
    return computeCounters(groups as any, retry);
  }

  /** Campaign + per-status breakdown + display-status counters that reconcile with the recipient rows. */
  async details(id: string) {
    const campaign = await this.findOne(id);
    const counters = await this.countersFor(id);
    const raw: Record<string, number> = { PENDING: counters.pending + counters.retry, SENDING: counters.sending, SENT: counters.accepted, FAILED: counters.failed + counters.unknown };
    const ex = await this.prisma.newsletterRecipient.groupBy({ by: ['status'], where: { campaignId: id, status: { in: ['SKIPPED', 'SUPPRESSED'] } }, _count: { _all: true } });
    ex.forEach((x: any) => (raw[x.status] = x._count._all));
    const statusCounts = Object.fromEntries(Object.entries(raw).filter(([, v]) => v > 0));
    return { ...campaign, statusCounts, counters };
  }

  private static RECIPIENT_SELECT = {
    id: true, campaignId: true, target: true, email: true, phone: true, name: true, subscriberId: true, manualRecipientId: true,
    sourceType: true, sources: true, status: true, attempts: true, nextAttemptAt: true, failureReason: true,
    outcomeUnknown: true, sentAt: true, providerMessageId: true, updatedAt: true,
  } as const; // NOTE: claimToken / lockedAt / handoffAt are never sent to the browser

  /**
   * Server-side pagination, filtering (display status, source, search) and sorting. Database-backed: never loads
   * more than one page. `status` accepts the display statuses and, for compatibility, the stored ones.
   */
  async findRecipients(
    campaignId: string,
    params?: Partial<RecipientsQueryDto> & { status?: string },
  ) {
    await this.findOne(campaignId);
    const { page, limit, skip } = pageOf(params?.page, params?.limit, 50);
    const and: Prisma.NewsletterRecipientWhereInput[] = [{ campaignId }];
    const st = params?.status;
    if (st) {
      if (['PENDING', 'SENDING', 'ACCEPTED', 'FAILED', 'RETRY', 'UNKNOWN', 'EXCLUDED'].includes(st))
        and.push(displayStatusWhere(st as DisplayStatus) as Prisma.NewsletterRecipientWhereInput);
      else if (['SENT', 'SKIPPED', 'SUPPRESSED'].includes(st)) and.push({ status: st as 'SENT' | 'SKIPPED' | 'SUPPRESSED' });
    }
    if (params?.source) and.push({ sourceType: params.source });
    if (params?.search) {
      const c = { contains: params.search, mode: 'insensitive' as const };
      and.push({ OR: [{ target: c }, { name: c }] });
    }
    const dir = params?.dir === 'desc' ? 'desc' : 'asc';
    const sortField = (['target', 'status', 'attempts', 'updatedAt', 'sourceType'] as const).find((f) => f === params?.sort) ?? 'target';
    const where: Prisma.NewsletterRecipientWhereInput = { AND: and };
    const [rows, total] = await Promise.all([
      this.prisma.newsletterRecipient.findMany({
        where, skip, take: limit,
        orderBy: [{ [sortField]: dir } as Prisma.NewsletterRecipientOrderByWithRelationInput, { id: 'asc' }],
        select: NewsletterService.RECIPIENT_SELECT,
      }),
      this.prisma.newsletterRecipient.count({ where }),
    ]);
    return {
      data: rows.map((r: any) => ({ ...r, displayStatus: displayStatus(r) })),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  /** Append-only recipient history (audit). Cursor = event id (`after`), ascending. No addresses, no content. */
  async listEvents(campaignId: string, q: EventsQueryDto) {
    await this.findOne(campaignId);
    const limit = Math.min(500, Math.max(1, q.limit ?? 100));
    let after: bigint | undefined;
    if (q.after !== undefined) {
      if (!/^\d{1,18}$/.test(q.after)) throw new BadRequestException('Invalid cursor');
      after = BigInt(q.after);
    }
    const rows = await this.prisma.newsletterRecipientEvent.findMany({
      where: { campaignId, ...(after !== undefined ? { id: { gt: after } } : {}), ...(q.recipientId ? { recipientId: q.recipientId } : {}) },
      orderBy: { id: 'asc' },
      take: limit,
    });
    const data = rows.map((e: any) => ({ ...e, id: String(e.id) }));
    return { data, nextCursor: data.length ? data[data.length - 1].id : (q.after ?? null) };
  }

  providers() {
    return {
      EMAIL: this.messaging.isConfigured('EMAIL'),
      WHATSAPP: this.messaging.isConfigured('WHATSAPP'),
      SMS: this.messaging.isConfigured('SMS'),
    };
  }

  /** Per-channel state (CONFIGURED / NOT_CONFIGURED / INVALID) with variable NAMES and explanations - no values. */
  providerStatus() {
    return this.messaging.allStatuses();
  }

  /** Admin-triggered, side-effect-free connection test of ONE provider. */
  testProvider(channel: 'EMAIL' | 'WHATSAPP' | 'SMS') {
    return this.messaging.testConnection(channel);
  }

  // ------------------------------------------------------------------- import

  /** An import never opts anyone in unless the admin explicitly confirms consent AND says where the list came from. */
  private importConsent(c?: ImportConsentDto): ImportConsent {
    if (!c || !c.confirmed) return { confirmed: false };
    const note = (c.note ?? '').trim();
    if (note.length < 10)
      throw new BadRequestException(
        'To confirm consent for an import, describe where the list came from and how consent was collected (at least 10 characters)',
      );
    return { confirmed: true, note: note.slice(0, 300) };
  }

  /** Chunked lookup (no per-row query): every existing contact that owns one of these addresses/numbers. */
  private async findExistingContacts(emails: string[], phones: string[]) {
    const found = new Map<
      string,
      { id: string; name: string | null; email: string | null; extraEmails: string[]; phone: string | null; consentStatus: 'NONE' | 'OPTED_IN' | 'WITHDRAWN' }
    >();
    const n = Math.max(emails.length, phones.length);
    for (let i = 0; i < n; i += 500) {
      const e = emails.slice(i, i + 500);
      const ph = phones.slice(i, i + 500);
      if (!e.length && !ph.length) continue;
      const part = await this.prisma.subscriber.findMany({
        where: {
          OR: [
            ...(e.length ? [{ email: { in: e } }, { extraEmails: { hasSome: e } }] : []),
            ...(ph.length ? [{ phone: { in: ph } }] : []),
          ],
        },
        select: { id: true, name: true, email: true, extraEmails: true, phone: true, consentStatus: true },
      });
      part.forEach((c) => found.set(c.id, c));
    }
    return [...found.values()];
  }

  /** Validation + duplicate + existing-contact + suppression analysis shared by preview and commit. */
  private async analyseImport(rows: ImportRowDto[]) {
    const checked = rows.map((r, i) => {
      const errors: string[] = [];
      const name = cleanCell(r.name) || null;
      const rawEmail = cleanCell(r.email, 254);
      const rawPhone = cleanCell(r.phone, 40);
      const email = rawEmail ? normalizeEmail(rawEmail) : null;
      const phone = rawPhone ? normalizePhone(rawPhone) : null;
      if (rawEmail && !email) errors.push('Invalid email');
      if (rawPhone && !phone) errors.push('Invalid phone number');
      if (!rawEmail && !rawPhone) errors.push('Needs an email or a phone number');
      return {
        row: i + 1,
        name,
        email,
        phone,
        errors,
        duplicateInFile: false,
        existing: false,
        suppressed: false,
        existingConsent: null as 'NONE' | 'OPTED_IN' | 'WITHDRAWN' | null,
      };
    });
    const seenE = new Set<string>();
    const seenP = new Set<string>();
    for (const c of checked) {
      if (c.errors.length) continue;
      if ((c.email && seenE.has(c.email)) || (c.phone && seenP.has(c.phone)))
        c.duplicateInFile = true;
      if (c.email) seenE.add(c.email);
      if (c.phone) seenP.add(c.phone);
    }
    const emails = [...seenE];
    const phones = [...seenP];
    const [contacts, emailSup, waSup, smsSup] = await Promise.all([
      this.findExistingContacts(emails, phones),
      this.consent.suppressedSet('EMAIL', emails),
      this.consent.suppressedSet('WHATSAPP', phones),
      this.consent.suppressedSet('SMS', phones),
    ]);
    const byEmail = new Map<string, (typeof contacts)[number]>();
    const byPhone = new Map<string, (typeof contacts)[number]>();
    for (const k of contacts) {
      [k.email, ...k.extraEmails].filter(Boolean).forEach((e) => byEmail.set((e as string).toLowerCase(), k));
      if (k.phone) byPhone.set(k.phone, k);
    }
    const contactOf = (c: { email: string | null; phone: string | null }) =>
      (c.email && byEmail.get(c.email)) || (c.phone && byPhone.get(c.phone)) || null;
    for (const c of checked) {
      if (c.errors.length) continue;
      const k = contactOf(c);
      c.existing = !!k;
      c.existingConsent = k?.consentStatus ?? null;
      c.suppressed = !!((c.email && emailSup.has(c.email)) || (c.phone && (waSup.has(c.phone) || smsSup.has(c.phone))));
    }
    return { checked, contactOf };
  }

  /** Validate rows (from a CSV/XLSX parsed in the browser); nothing is written. */
  async previewImport(rows: ImportRowDto[], consentDto?: ImportConsentDto) {
    const consent = this.importConsent(consentDto);
    const { checked, contactOf } = await this.analyseImport(rows);
    const live = checked.filter((c) => !c.errors.length && !c.duplicateInFile);
    const willBeOptedIn = live.filter((c) => {
      const a = importConsentAction(contactOf(c) ? { consentStatus: c.existingConsent ?? 'NONE' } : null, consent, c.suppressed);
      return a === 'create_opted_in' || a === 'promote';
    }).length;
    return {
      rows: checked,
      consentMode: consent.confirmed ? ('CONFIRMED' as const) : ('NONE' as const),
      summary: {
        total: checked.length,
        valid: live.length,
        invalid: checked.filter((c) => c.errors.length).length,
        duplicatesInFile: checked.filter((c) => c.duplicateInFile).length,
        alreadyExisting: live.filter((c) => c.existing).length,
        suppressed: live.filter((c) => c.suppressed).length,
        willBeOptedIn,
        // contacts that will exist but will NOT be emailable until consent is recorded
        withoutConsent: live.filter((c) => !c.existing && (!consent.confirmed || c.suppressed)).length,
      },
    };
  }

  /**
   * Re-validates server-side, then creates new contacts (bulk) and fills the gaps of existing ones. Consent rules:
   * a new contact is stored WITHOUT consent unless the admin confirmed consent for the file; an existing contact's
   * consent is never lowered or reset, a WITHDRAWN or suppressed contact is never touched, and a duplicate import
   * is a no-op for consent.
   */
  async commitImport(rows: ImportRowDto[], consentDto?: ImportConsentDto, adminId?: string) {
    const consent = this.importConsent(consentDto);
    const { checked, contactOf } = await this.analyseImport(rows);
    const now = new Date();
    const creates: Prisma.SubscriberCreateManyInput[] = [];
    const updates: Array<{ id: string; data: Prisma.SubscriberUpdateInput }> = [];
    let optedIn = 0;
    let suppressedBlocked = 0;
    for (const c of checked) {
      if (c.errors.length || c.duplicateInFile) continue;
      const existing = contactOf(c);
      const action = importConsentAction(
        existing ? { consentStatus: existing.consentStatus } : null,
        consent,
        c.suppressed,
      );
      if (action === 'blocked_suppressed') suppressedBlocked++;
      const promote = consent.confirmed && (action === 'create_opted_in' || action === 'promote');
      const consentFields = promote
        ? {
            consentStatus: 'OPTED_IN' as const,
            consentAt: now,
            consentSource: 'import_confirmed',
            consentNote: (consent as { note: string }).note,
            consentRecordedById: adminId ?? null,
          }
        : {};
      if (promote) optedIn++;
      if (existing) {
        // Only fill what is missing: an import never overwrites data an admin or customer set.
        const data: Prisma.SubscriberUpdateInput = { ...consentFields };
        if (!existing.name && c.name) data.name = c.name;
        if (!existing.phone && c.phone) data.phone = c.phone;
        if (!existing.email && c.email) data.email = c.email;
        if (Object.keys(data).length) updates.push({ id: existing.id, data });
      } else {
        creates.push({ name: c.name, email: c.email, phone: c.phone, source: 'import', ...consentFields });
      }
    }
    let created = 0;
    for (let i = 0; i < creates.length; i += 500) {
      const r = await this.prisma.subscriber.createMany({ data: creates.slice(i, i + 500), skipDuplicates: true });
      created += r.count; // a concurrent duplicate is skipped, never an error
    }
    let updated = 0;
    for (let i = 0; i < updates.length; i += 50) {
      const chunk = updates.slice(i, i + 50);
      try {
        await this.prisma.$transaction(chunk.map((u) => this.prisma.subscriber.update({ where: { id: u.id }, data: u.data })));
        updated += chunk.length;
      } catch {
        for (const u of chunk) {
          try {
            await this.prisma.subscriber.update({ where: { id: u.id }, data: u.data });
            updated++;
          } catch {
            /* unique clash with another contact: leave as is */
          }
        }
      }
    }
    const invalid = checked.filter((c) => c.errors.length).length;
    const duplicates = checked.filter((c) => c.duplicateInFile).length;
    await this.auditSafe({
      actorId: adminId ?? null,
      action: 'newsletter.import',
      module: 'newsletter',
      after: {
        created, updated, invalid, duplicates, optedIn, suppressedBlocked,
        consentConfirmed: consent.confirmed,
        consentNote: consent.confirmed ? consent.note : null,
      },
    });
    return {
      created, updated, invalid, duplicates, total: checked.length,
      optedIn, suppressedBlocked, consentMode: consent.confirmed ? ('CONFIRMED' as const) : ('NONE' as const),
    };
  }
}
