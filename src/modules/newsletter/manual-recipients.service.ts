/* eslint-disable @typescript-eslint/no-explicit-any */
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { normalizeEmail } from '../../common/utils/contact.util';
import { MarketingConsentService } from './marketing-consent.service';
import { AuditLogService } from '../rbac/audit-log.service';
import type {
  ManualImportRowDto,
  ManualRecipientConsentDto,
  ManualRecipientInputDto,
  ManualRecipientUpdateDto,
  ManualRecipientsBulkDto,
  ManualRecipientsQueryDto,
} from './dto/create-newsletter-campaign.dto';

/** Splits free text on whitespace, commas and semicolons ("a@x.com, b@y.com\nc@z.com"), angle-bracket names stripped. */
export function splitEmails(text: string): string[] {
  return text
    .split(/[\s,;]+/)
    .map((x) => x.replace(/^<|>$/g, '').trim())
    .filter(Boolean);
}

export interface BulkResult {
  total: number;
  created: number;
  invalid: string[];
  duplicatesInInput: string[];
  alreadyExisting: string[];
}

/**
 * MANUAL BULK E-MAIL source. Separate table from `subscribers`. Adding an address is NEVER consent: entries start with
 * consentStatus NONE and are excluded from marketing campaigns (with a visible reason) until an admin records consent
 * evidence. Suppression (unsubscribe) always wins, and deleting/re-adding an entry cannot bypass it (suppression is
 * keyed by address, not by entry).
 */
@Injectable()
export class ManualRecipientsService {
  private readonly logger = new Logger(ManualRecipientsService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly consent: MarketingConsentService,
    private readonly audit: AuditLogService,
  ) {}

  private async auditSafe(entry: Parameters<AuditLogService['record']>[0]) {
    try {
      await this.audit.record(entry);
    } catch (e) {
      this.logger.error(`Audit write failed for ${entry.action}: ${e instanceof Error ? e.message : e}`);
    }
  }

  private where(q: ManualRecipientsQueryDto, ids?: { suppressed: string[] }): Prisma.NewsletterManualRecipientWhereInput {
    const and: Prisma.NewsletterManualRecipientWhereInput[] = [];
    if (q.consent) and.push({ consentStatus: q.consent });
    if (q.search) {
      const c = { contains: q.search, mode: 'insensitive' as const };
      and.push({ OR: [{ email: c }, { name: c }, { notes: c }, { sourceLabel: c }] });
    }
    if (q.eligibility && ids) {
      if (q.eligibility === 'suppressed') and.push({ id: { in: ids.suppressed } });
      else if (q.eligibility === 'eligible') and.push({ consentStatus: 'OPTED_IN' }, { id: { notIn: ids.suppressed } });
      else and.push({ OR: [{ consentStatus: { not: 'OPTED_IN' } }, { id: { in: ids.suppressed } }] });
    }
    return and.length ? { AND: and } : {};
  }

  /** ids of manual entries whose address is under an ACTIVE e-mail suppression (bounded by the suppression list). */
  private async suppressedIds(): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT m.id FROM newsletter_manual_recipients m
        JOIN marketing_suppressions s ON s.channel = 'EMAIL' AND s.target = m."normalizedEmail" AND s."liftedAt" IS NULL
       LIMIT 20000`);
    return rows.map((r) => r.id);
  }

  async list(q: ManualRecipientsQueryDto) {
    const page = Math.max(1, q.page ?? 1);
    const limit = Math.min(100, Math.max(1, q.limit ?? 20));
    const sup = q.eligibility ? await this.suppressedIds() : [];
    const where = this.where(q, { suppressed: sup });
    const [rows, total] = await Promise.all([
      this.prisma.newsletterManualRecipient.findMany({ where, skip: (page - 1) * limit, take: limit, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }] }),
      this.prisma.newsletterManualRecipient.count({ where }),
    ]);
    const suppressed = await this.consent.suppressedSet('EMAIL', rows.map((r) => r.normalizedEmail));
    return {
      data: rows.map((r) => this.present(r, suppressed.has(r.normalizedEmail))),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  /** eligibility + the reason in plain words, so the admin always sees why an entry would be excluded. */
  private present(r: any, suppressed: boolean) {
    const eligible = r.consentStatus === 'OPTED_IN' && !suppressed;
    const reason = eligible
      ? null
      : suppressed
        ? 'Unsubscribed / on the suppression list'
        : r.consentStatus === 'WITHDRAWN'
          ? 'Marketing consent was withdrawn'
          : 'No marketing consent recorded (adding an address is not consent)';
    return { ...r, suppressed, eligible, ineligibleReason: reason };
  }

  async create(dto: ManualRecipientInputDto, adminId?: string) {
    const norm = normalizeEmail(dto.email);
    if (!norm) throw new BadRequestException('Enter a valid email address');
    try {
      const row = await this.prisma.newsletterManualRecipient.create({
        data: { email: dto.email.trim(), normalizedEmail: norm, name: dto.name || null, notes: dto.notes || null, sourceLabel: dto.sourceLabel || null, createdById: adminId ?? null },
      });
      await this.auditSafe({ actorId: adminId ?? null, action: 'newsletter.manual_recipient.create', module: 'newsletter', entityId: row.id, after: { sourceLabel: dto.sourceLabel ?? null } });
      return this.present(row, (await this.consent.suppressedSet('EMAIL', [norm])).has(norm));
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') throw new ConflictException('This address is already in the manual list');
      throw e;
    }
  }

  /** Adds many addresses; invalid and duplicate entries are REPORTED, never silently dropped. */
  async bulkCreate(dto: ManualRecipientsBulkDto, adminId?: string): Promise<BulkResult> {
    const raw = [...(dto.emails ?? []), ...(dto.text ? splitEmails(dto.text) : [])].map((x) => x.trim()).filter(Boolean);
    if (raw.length === 0) throw new BadRequestException('Enter at least one email address');
    if (raw.length > 1000) throw new BadRequestException('Add at most 1000 addresses per request');
    const invalid: string[] = [];
    const dupInput: string[] = [];
    const seen = new Map<string, string>();
    for (const r of raw) {
      const n = normalizeEmail(r);
      if (!n) { invalid.push(r.slice(0, 120)); continue; }
      if (seen.has(n)) { dupInput.push(n); continue; }
      seen.set(n, r);
    }
    const norms = [...seen.keys()];
    const existing = norms.length
      ? await this.prisma.newsletterManualRecipient.findMany({ where: { normalizedEmail: { in: norms } }, select: { normalizedEmail: true } })
      : [];
    const have = new Set(existing.map((e) => e.normalizedEmail));
    const fresh = norms.filter((n) => !have.has(n));
    let created = 0;
    if (fresh.length) {
      const res = await this.prisma.newsletterManualRecipient.createMany({
        data: fresh.map((n) => ({ email: seen.get(n)!, normalizedEmail: n, sourceLabel: dto.sourceLabel || null, createdById: adminId ?? null })),
        skipDuplicates: true, // a concurrent request cannot make this fail
      });
      created = res.count;
    }
    await this.auditSafe({
      actorId: adminId ?? null, action: 'newsletter.manual_recipient.bulk_create', module: 'newsletter',
      after: { received: raw.length, created, invalid: invalid.length, duplicatesInInput: dupInput.length, alreadyExisting: have.size },
    });
    return { total: raw.length, created, invalid, duplicatesInInput: dupInput, alreadyExisting: [...have] };
  }

  /**
   * CSV import analysis, shared by preview and commit so both always agree. Row numbers are spreadsheet rows
   * (header = 1). A row is invalid (no/bad address), a duplicate of an earlier row in the file, an address that is
   * already a manual recipient, or new. `suppressed` (previously unsubscribed) rows are still importable: they stay
   * excluded from marketing because suppression is keyed by address.
   */
  private async analyseImport(rows: ManualImportRowDto[]) {
    const seen = new Set<string>();
    const checked = rows.map((r, i) => {
      const email = (r.email ?? '').trim();
      const norm = email ? normalizeEmail(email) : null;
      const errors: string[] = [];
      if (!email) errors.push('Missing email');
      else if (!norm) errors.push('Invalid email');
      const duplicateInFile = !!norm && seen.has(norm);
      if (norm) seen.add(norm);
      return {
        row: i + 2, email: email.slice(0, 254), normalizedEmail: norm, name: (r.name ?? '').trim().slice(0, 120) || null,
        notes: (r.notes ?? '').trim().slice(0, 300) || null, errors, duplicateInFile, existing: false, suppressed: false,
      };
    });
    const norms = [...new Set(checked.filter((c) => c.normalizedEmail).map((c) => c.normalizedEmail as string))];
    const have = new Set<string>();
    for (let i = 0; i < norms.length; i += 1000) {
      const found = await this.prisma.newsletterManualRecipient.findMany({ where: { normalizedEmail: { in: norms.slice(i, i + 1000) } }, select: { normalizedEmail: true } });
      found.forEach((f: { normalizedEmail: string }) => have.add(f.normalizedEmail));
    }
    const suppressed = norms.length ? await this.consent.suppressedSet('EMAIL', norms) : new Set<string>();
    for (const c of checked) {
      c.existing = !!c.normalizedEmail && have.has(c.normalizedEmail);
      c.suppressed = !!c.normalizedEmail && suppressed.has(c.normalizedEmail);
    }
    return checked;
  }

  async importPreview(rows: ManualImportRowDto[]) {
    if (!rows?.length) throw new BadRequestException('The file has no rows');
    const checked = await this.analyseImport(rows);
    const fresh = checked.filter((c) => !c.errors.length && !c.duplicateInFile && !c.existing);
    return {
      rows: checked.map(({ normalizedEmail: _n, ...c }) => c),
      summary: {
        total: checked.length,
        willImport: fresh.length,
        invalid: checked.filter((c) => c.errors.length).length,
        duplicatesInFile: checked.filter((c) => !c.errors.length && c.duplicateInFile).length,
        alreadyExisting: checked.filter((c) => !c.errors.length && !c.duplicateInFile && c.existing).length,
        suppressed: fresh.filter((c) => c.suppressed).length,
      },
      consentNote: 'Imported addresses are saved WITHOUT marketing consent. Record consent evidence per recipient afterwards.',
    };
  }

  async importCommit(rows: ManualImportRowDto[], sourceLabel: string | undefined, adminId?: string) {
    if (!rows?.length) throw new BadRequestException('The file has no rows');
    const checked = await this.analyseImport(rows);
    const fresh = checked.filter((c) => !c.errors.length && !c.duplicateInFile && !c.existing);
    let created = 0;
    for (let i = 0; i < fresh.length; i += 500) {
      const res = await this.prisma.newsletterManualRecipient.createMany({
        data: fresh.slice(i, i + 500).map((c) => ({
          email: c.email, normalizedEmail: c.normalizedEmail as string, name: c.name, notes: c.notes,
          sourceLabel: sourceLabel || 'csv_import', createdById: adminId ?? null, // consentStatus defaults to NONE: a file is not consent
        })),
        skipDuplicates: true, // a concurrent import or request cannot make this fail
      });
      created += res.count;
    }
    const summary = {
      total: checked.length,
      imported: created,
      invalid: checked.filter((c) => c.errors.length).length,
      duplicatesInFile: checked.filter((c) => !c.errors.length && c.duplicateInFile).length,
      alreadyExisting: checked.filter((c) => !c.errors.length && !c.duplicateInFile && c.existing).length,
      // valid new rows that a concurrent request created first
      skippedConcurrent: fresh.length - created,
    };
    await this.auditSafe({ actorId: adminId ?? null, action: 'newsletter.manual_recipient.csv_import', module: 'newsletter', after: { ...summary, sourceLabel: sourceLabel ?? null } });
    return { ...summary, skipped: summary.invalid + summary.duplicatesInFile + summary.alreadyExisting + summary.skippedConcurrent };
  }

  private async find(id: string) {
    const r = await this.prisma.newsletterManualRecipient.findUnique({ where: { id } });
    if (!r) throw new NotFoundException('Manual recipient not found');
    return r;
  }

  async update(id: string, dto: ManualRecipientUpdateDto, adminId?: string) {
    const cur = await this.find(id);
    const data: Prisma.NewsletterManualRecipientUpdateInput = {};
    if (dto.name !== undefined) data.name = dto.name || null;
    if (dto.notes !== undefined) data.notes = dto.notes || null;
    if (dto.sourceLabel !== undefined) data.sourceLabel = dto.sourceLabel || null;
    let consentReset = false;
    if (dto.email !== undefined) {
      const norm = normalizeEmail(dto.email);
      if (!norm) throw new BadRequestException('Enter a valid email address');
      if (norm !== cur.normalizedEmail) {
        // a different address NEVER inherits the old address's consent (or withdrawal) evidence
        Object.assign(data, { email: dto.email.trim(), normalizedEmail: norm, consentStatus: 'NONE', consentAt: null, consentNote: null, consentRecordedById: null, withdrawnAt: null });
        consentReset = cur.consentStatus !== 'NONE';
      } else data.email = dto.email.trim();
    }
    try {
      const row = await this.prisma.newsletterManualRecipient.update({ where: { id }, data });
      await this.auditSafe({ actorId: adminId ?? null, action: 'newsletter.manual_recipient.update', module: 'newsletter', entityId: id, after: { addressChanged: !!data.normalizedEmail, consentReset } });
      return this.present(row, (await this.consent.suppressedSet('EMAIL', [row.normalizedEmail])).has(row.normalizedEmail));
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') throw new ConflictException('This address is already in the manual list');
      throw e;
    }
  }

  async remove(id: string, adminId?: string) {
    await this.find(id);
    await this.prisma.newsletterManualRecipient.delete({ where: { id } });
    // campaigns keep their history; a queued recipient of a deleted entry is NOT sent (dispatch-time consent check)
    await this.auditSafe({ actorId: adminId ?? null, action: 'newsletter.manual_recipient.delete', module: 'newsletter', entityId: id });
    return { deleted: true };
  }

  /** Records explicit consent evidence. Refused for an address that unsubscribed (suppression wins). */
  async recordConsent(id: string, dto: ManualRecipientConsentDto, adminId?: string) {
    const cur = await this.find(id);
    if ((await this.consent.suppressedSet('EMAIL', [cur.normalizedEmail])).has(cur.normalizedEmail))
      throw new BadRequestException('This address unsubscribed or is suppressed; consent cannot be recorded here');
    if (cur.consentStatus === 'WITHDRAWN' && !dto.reconsent)
      throw new BadRequestException('This person withdrew consent. Confirm fresh consent (re-consent) to re-enable sending.');
    const row = await this.prisma.newsletterManualRecipient.update({
      where: { id },
      data: { consentStatus: 'OPTED_IN', consentAt: new Date(), consentNote: dto.note, consentRecordedById: adminId ?? null, withdrawnAt: null },
    });
    await this.auditSafe({ actorId: adminId ?? null, action: 'newsletter.manual_recipient.consent', module: 'newsletter', entityId: id, before: { consentStatus: cur.consentStatus }, after: { consentStatus: 'OPTED_IN', reconsent: !!dto.reconsent } });
    return this.present(row, false);
  }

  async withdraw(id: string, adminId?: string) {
    await this.find(id);
    const row = await this.prisma.newsletterManualRecipient.update({ where: { id }, data: { consentStatus: 'WITHDRAWN', withdrawnAt: new Date() } });
    await this.auditSafe({ actorId: adminId ?? null, action: 'newsletter.manual_recipient.withdraw', module: 'newsletter', entityId: id });
    return this.present(row, (await this.consent.suppressedSet('EMAIL', [row.normalizedEmail])).has(row.normalizedEmail));
  }

  /** Audit history of one entry (newest first, bounded). */
  async history(id: string) {
    const rows = await this.prisma.auditLog.findMany({
      where: { module: 'newsletter', entityId: id },
      orderBy: { createdAt: 'desc' },
      take: 100,
      select: { id: true, action: true, actorId: true, createdAt: true, before: true, after: true },
    });
    return { data: rows };
  }
}
