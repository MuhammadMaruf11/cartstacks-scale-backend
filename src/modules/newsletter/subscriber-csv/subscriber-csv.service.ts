/* eslint-disable @typescript-eslint/no-unnecessary-type-assertion */
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call */
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash } from 'crypto';
import { PrismaService } from '../../../prisma/prisma.service';
import { MarketingConsentService } from '../marketing-consent.service';
import { NewsletterService } from '../newsletter.service';
import type { SubscriberCsvExportDto } from './dto/subscriber-csv.dto';
import {
  BatchStateError,
  ContactConflictError,
  buildPlan,
  runBatch,
  type BatchRecord,
  type BatchStatus,
  type BatchStore,
  type ContactPorts,
} from './subscriber-csv.engine';
import {
  CSV_BATCH_SIZE,
  CsvInputError,
  EXPORT_MAX_ROWS,
  EXPORT_MAX_SELECTED_IDS,
  assertSubscriberCsvUpload,
  buildSampleRows,
  contactToRecord,
  errorReportCsv,
  exportFileName,
  exportHeaderChunk,
  exportRecordLine,
  fieldGuide,
  parseRow,
  parseSubscriberCsv,
  previewSummary,
  resultSummary,
  safeFileName,
  sampleCsv,
  templateCsv,
  type PlannedRow,
} from './subscriber-csv.util';

const PAGE = 1000;

const CONTACT_SELECT = {
  id: true,
  email: true,
  extraEmails: true,
  name: true,
  phone: true,
  source: true,
  consentStatus: true,
  consentAt: true,
  consentSource: true,
  consentNote: true,
  consentTextVersion: true,
  withdrawnAt: true,
  createdAt: true,
} as const;

const isUnique = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';

/** What the screens get for a row: the email as typed, the decision and the messages — never ids or other personal data. */
const publicRow = (r: PlannedRow) => ({
  line: r.line,
  email: r.rawEmail,
  phone: r.rawPhone,
  action: r.action,
  status: r.status,
  errors: r.errors,
  warnings: r.warnings,
  changes: r.changes,
  safetySkipped: r.safetySkipped,
  outcome: r.outcome ?? null,
  failure: r.failure ?? null,
});

/**
 * PHASE 12B — newsletter subscriber CSV export & import. A thin Nest adapter around the framework-free engine: contacts
 * are created and updated ONLY through the existing NewsletterService.createContact / updateContact (so address
 * normalisation, uniqueness and the "new address never inherits consent" rule are the ones every other screen uses).
 * This service never writes consent fields, suppression rows, campaigns or messages.
 */
@Injectable()
export class SubscriberCsvService {
  private readonly logger = new Logger(SubscriberCsvService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly newsletter: NewsletterService,
    private readonly consent: MarketingConsentService,
  ) {}

  // ----------------------------------------------------------------------------------------------- static downloads
  template() {
    return templateCsv();
  }

  guide() {
    return fieldGuide();
  }

  /** Built from the real column registry and the live contact list so it previews as all-CREATE through the real pipeline. */
  async sample() {
    const [emails, phones] = await Promise.all([
      this.prisma.subscriber.findMany({
        where: { email: { startsWith: 'sample.subscriber' } },
        select: { email: true },
        take: 5000,
      }),
      this.prisma.subscriber.findMany({
        where: { phone: { startsWith: '8801712' } },
        select: { phone: true },
        take: 5000,
      }),
    ]);
    const e = new Set<string>(
      emails.map((x: { email: string | null }) =>
        (x.email ?? '').toLowerCase(),
      ),
    );
    const p = new Set<string>(
      phones.map((x: { phone: string | null }) => x.phone ?? ''),
    );
    return sampleCsv(
      buildSampleRows({
        emailTaken: (x) => e.has(x),
        phoneTaken: (x) => p.has(x),
      }),
    );
  }

  // ----------------------------------------------------------------------------------------------------------- export
  async export(actorId: string, req: SubscriberCsvExportDto) {
    let where: Prisma.SubscriberWhereInput;
    if (req.scope === 'selected') {
      const ids = [...new Set(req.ids ?? [])];
      if (ids.length === 0)
        throw new BadRequestException('Select at least one contact to export.');
      if (ids.length > EXPORT_MAX_SELECTED_IDS)
        throw new BadRequestException(
          `You can export at most ${EXPORT_MAX_SELECTED_IDS} selected contacts at once.`,
        );
      where = { id: { in: ids } };
    } else if (req.scope === 'filtered') {
      where = this.newsletter.contactWhere(req.filters ?? {});
    } else {
      where = {};
    }
    const total = await this.prisma.subscriber.count({ where });
    if (total > EXPORT_MAX_ROWS) {
      throw new BadRequestException(
        `This export has ${total} contacts; the limit is ${EXPORT_MAX_ROWS}. Narrow the filters (for example by date) and export in parts.`,
      );
    }
    const chunks: string[] = [exportHeaderChunk()];
    let rows = 0;
    let cursor: string | undefined;
    for (;;) {
      const page = await this.prisma.subscriber.findMany({
        where,
        take: PAGE,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        select: CONTACT_SELECT,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      if (page.length === 0) break;
      const flags = await this.consent.suppressionFlags(page);
      for (const c of page) {
        chunks.push(
          exportRecordLine(
            contactToRecord(c as any, flags.get(c.id)?.email ?? false),
          ),
        );
        rows++;
      }
      cursor = page[page.length - 1].id;
      if (page.length < PAGE) break;
    }
    await this.consent.recordAudit({
      actorId,
      action: 'newsletter.subscribers.csv_export',
      module: 'newsletter',
      // counts and filter NAMES only: never an address
      after: {
        scope: req.scope,
        rows,
        filters: req.scope === 'filtered' ? Object.keys(req.filters ?? {}) : [],
      },
    });
    return { csv: chunks.join(''), fileName: exportFileName(), rows };
  }

  // ----------------------------------------------------------------------------------------------------------- ports
  private ports(actorId: string): ContactPorts {
    return {
      find: async (emails, phones) => {
        const rows = await this.prisma.subscriber.findMany({
          where: {
            OR: [
              ...(emails.length
                ? [
                    { email: { in: emails } },
                    { extraEmails: { hasSome: emails } },
                  ]
                : []),
              ...(phones.length ? [{ phone: { in: phones } }] : []),
            ],
          },
          select: {
            id: true,
            email: true,
            extraEmails: true,
            name: true,
            phone: true,
            consentStatus: true,
            consentSource: true,
          },
        });
        return { contacts: rows as any };
      },
      create: async ({ email, name, phone }) => {
        try {
          // consent is never passed: the contact is created WITHOUT marketing consent (source "import")
          const c = await this.withPhoneLock(phone, () =>
            this.newsletter.createContact(
              {
                email: email ?? undefined,
                name: name ?? undefined,
                phone: phone ?? undefined,
              },
              actorId,
              { source: 'import' },
            ),
          );
          return { id: c.id };
        } catch (err) {
          if (err instanceof ConflictException || isUnique(err))
            throw new ContactConflictError();
          throw err;
        }
      },
      update: async (existing, change) => {
        try {
          // updateContact replaces the whole address set, so the CURRENT values are passed back unchanged; it never
          // changes consent (planning has already refused any phone change that would reset it)
          await this.withPhoneLock(change.phone ?? null, () =>
            this.newsletter.updateContact(
              existing.id,
              {
                email: existing.email ?? undefined,
                extraEmails: existing.extraEmails,
                name: change.name ?? existing.name ?? undefined,
                phone: change.phone ?? existing.phone ?? undefined,
              },
              actorId,
            ),
          );
        } catch (err) {
          if (
            err instanceof ConflictException ||
            err instanceof NotFoundException ||
            isUnique(err)
          )
            throw new ContactConflictError();
          throw err;
        }
      },
      onError: (err) =>
        this.logger.error(
          `subscriber csv row failed: ${err instanceof Error ? err.name : 'error'}`,
        ),
    };
  }

  /**
   * Email has a database UNIQUE constraint; phone does not (the contact service checks it before inserting). To keep two
   * concurrent imports from both creating the same phone-only contact, every write that sets a phone number runs while
   * holding a transaction-scoped Postgres advisory lock on that number: the second writer waits, then its own check
   * sees the committed contact and reports a conflict, which the engine re-plans into an UPDATE / no-change.
   */
  private async withPhoneLock<T>(
    phone: string | null,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (!phone) return fn();
    return this.prisma.$transaction(
      async (tx: Prisma.TransactionClient) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`subscriber-phone:${phone}`}))`;
        return fn();
      },
      { timeout: 30_000, maxWait: 30_000 },
    );
  }

  private store(): BatchStore {
    const toRecord = (b: any): BatchRecord => ({
      id: b.id,
      status: b.status as BatchStatus,
      rows: (b.rows ?? []) as PlannedRow[],
      lockedAt: b.lockedAt,
    });
    return {
      get: async (id) => {
        const b = await this.prisma.subscriberImportBatch.findUnique({
          where: { id },
        });
        return b ? toRecord(b) : null;
      },
      // ATOMIC: one UPDATE ... WHERE decides who owns the batch. The heartbeat is updatedAt (bumped by every progress write).
      claim: async (id, from, lease, staleBefore) => {
        const r = await this.prisma.subscriberImportBatch.updateMany({
          where: {
            id,
            OR: [
              { status: { in: from } },
              { status: 'PROCESSING', updatedAt: { lt: staleBefore } },
            ],
          },
          data: {
            status: 'PROCESSING',
            lockedAt: lease,
            ...(from.includes('PREVIEWED') ? { confirmedAt: lease } : {}),
          },
        });
        if (r.count !== 1) return null;
        const b = await this.prisma.subscriberImportBatch.findUnique({
          where: { id },
        });
        return b ? toRecord(b) : null;
      },
      progress: async (id, lease, rows) => {
        const r = await this.prisma.subscriberImportBatch.updateMany({
          where: { id, status: 'PROCESSING', lockedAt: lease },
          data: { rows: rows as unknown as Prisma.InputJsonValue },
        });
        return r.count === 1;
      },
      finish: async (id, lease, status, rows) => {
        const result = resultSummary(rows);
        const prev = await this.prisma.subscriberImportBatch.findUnique({
          where: { id },
          select: { summary: true },
        });
        const r = await this.prisma.subscriberImportBatch.updateMany({
          where: { id, status: 'PROCESSING', lockedAt: lease },
          data: {
            status,
            lockedAt: null,
            completedAt: new Date(),
            rows: rows as unknown as Prisma.InputJsonValue,
            createdRows: result.created,
            updatedRows: result.updated,
            unchangedRows: result.unchanged,
            failedRows: result.failed,
            summary: {
              ...((prev?.summary as object) ?? {}),
              result,
            } as unknown as Prisma.InputJsonValue,
          },
        });
        return r.count === 1;
      },
    };
  }

  // ---------------------------------------------------------------------------------------------------------- preview
  async preview(
    file:
      { buffer: Buffer; originalname?: string; mimetype?: string } | undefined,
    actorId: string,
  ) {
    let buffer: Buffer;
    let parsed: ReturnType<typeof parseSubscriberCsv>;
    try {
      buffer = assertSubscriberCsvUpload(file);
      parsed = parseSubscriberCsv(buffer);
    } catch (err) {
      throw new BadRequestException(
        err instanceof CsvInputError
          ? err.message
          : 'The uploaded file could not be read.',
      );
    }
    const warnings: string[] = [];
    if (parsed.unknownColumns.length)
      warnings.push(
        `Ignored unsupported column(s): ${parsed.unknownColumns.join(', ')}. Their values were NOT imported.`,
      );
    if (parsed.referenceColumns.length)
      warnings.push(
        `Read-only column(s) in this file: ${parsed.referenceColumns.join(', ')}. They are never written; consent, evidence and unsubscribe state cannot be changed by an import.`,
      );
    const fileHash = createHash('sha256').update(buffer).digest('hex');
    const previous = await this.prisma.subscriberImportBatch.findFirst({
      where: {
        fileHash,
        status: { in: ['COMPLETED', 'COMPLETED_WITH_ERRORS'] },
      },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    if (previous)
      warnings.push(
        `This exact file was already imported on ${previous.createdAt.toISOString().slice(0, 10)}. Importing it again changes nothing that is already up to date: contacts are matched by email, never duplicated.`,
      );

    const rows = await buildPlan(
      parsed.rows.map(parseRow),
      this.ports(actorId),
    );
    const summary = previewSummary(rows);
    const batch = await this.prisma.subscriberImportBatch.create({
      data: {
        fileName: safeFileName(file?.originalname, 'subscribers.csv'),
        fileHash,
        fileSize: buffer.length,
        status: 'PREVIEWED',
        totalRows: rows.length,
        validRows: summary.validRows,
        invalidRows: summary.invalidRows + summary.duplicateRows,
        warnings: warnings.length
          ? (warnings as unknown as Prisma.InputJsonValue)
          : undefined,
        summary: { preview: summary } as unknown as Prisma.InputJsonValue,
        rows: rows as unknown as Prisma.InputJsonValue,
        createdById: actorId,
      },
    });
    return this.view(batch, true);
  }

  // ------------------------------------------------------------------------------------------------------------ views
  private view(b: any, withRows: boolean) {
    return {
      id: b.id,
      fileName: b.fileName,
      fileSize: b.fileSize,
      status: b.status,
      totalRows: b.totalRows,
      summary: b.summary ?? null,
      warnings: (b.warnings as string[] | null) ?? [],
      batchSize: CSV_BATCH_SIZE,
      createdAt: b.createdAt,
      confirmedAt: b.confirmedAt,
      completedAt: b.completedAt,
      ...(withRows
        ? { rows: ((b.rows ?? []) as PlannedRow[]).map(publicRow) }
        : {}),
    };
  }

  async listBatches(page: number, limit: number) {
    const take = Math.min(100, Math.max(1, limit));
    const p = Math.max(1, page);
    const [data, total] = await Promise.all([
      this.prisma.subscriberImportBatch.findMany({
        orderBy: { createdAt: 'desc' },
        skip: (p - 1) * take,
        take,
        select: {
          id: true,
          fileName: true,
          fileSize: true,
          status: true,
          totalRows: true,
          summary: true,
          warnings: true,
          createdAt: true,
          confirmedAt: true,
          completedAt: true,
        },
      }),
      this.prisma.subscriberImportBatch.count(),
    ]);
    return {
      data: data.map((b: any) => this.view(b, false)),
      meta: {
        total,
        page: p,
        limit: take,
        totalPages: Math.ceil(total / take),
      },
    };
  }

  async getBatch(id: string, withRows = true) {
    const b = await this.prisma.subscriberImportBatch.findUnique({
      where: { id },
    });
    if (!b) throw new NotFoundException('Import not found');
    return this.view(b, withRows);
  }

  async errorReport(id: string) {
    const b = await this.prisma.subscriberImportBatch.findUnique({
      where: { id },
    });
    if (!b) throw new NotFoundException('Import not found');
    return {
      csv: errorReportCsv((b.rows ?? []) as unknown as PlannedRow[]),
      fileName: `cartstacks-scale-subscriber-import-errors-${id.slice(0, 8)}.csv`,
    };
  }

  async discard(id: string) {
    const r = await this.prisma.subscriberImportBatch.updateMany({
      where: { id, status: 'PREVIEWED' },
      data: {
        status: 'DISCARDED',
        rows: [] as unknown as Prisma.InputJsonValue,
      },
    });
    if (r.count === 0) {
      const b = await this.prisma.subscriberImportBatch.findUnique({
        where: { id },
        select: { status: true },
      });
      if (!b) throw new NotFoundException('Import not found');
      if (b.status !== 'DISCARDED')
        throw new ConflictException(
          'Only an import that has not been confirmed can be discarded.',
        );
    }
    return this.getBatch(id, false);
  }

  // ------------------------------------------------------------------------------------------------- confirm / retry
  private async run(id: string, actorId: string, mode: 'confirm' | 'retry') {
    try {
      const r = await runBatch(this.store(), this.ports(actorId), id, mode);
      if (!r.alreadyProcessed)
        await this.consent.recordAudit({
          actorId,
          action:
            mode === 'confirm'
              ? 'newsletter.subscribers.csv_import'
              : 'newsletter.subscribers.csv_import_retry',
          module: 'newsletter',
          entityId: id,
          // counts only: no address, name or phone ever enters the audit log. Consent is never changed by an import.
          after: { ...r.summary, status: r.status, consentChanged: 0 },
        });
      return {
        ...(await this.getBatch(id, true)),
        alreadyProcessed: r.alreadyProcessed,
      };
    } catch (err) {
      if (err instanceof BatchStateError) {
        if (err.code === 'NOT_FOUND') throw new NotFoundException(err.message);
        if (err.code === 'NOT_PREVIEWED' || err.code === 'NOTHING_TO_RETRY')
          throw new BadRequestException(err.message);
        throw new ConflictException(err.message);
      }
      throw err;
    }
  }

  confirm(id: string, actorId: string) {
    return this.run(id, actorId, 'confirm');
  }

  retry(id: string, actorId: string) {
    return this.run(id, actorId, 'retry');
  }
}
