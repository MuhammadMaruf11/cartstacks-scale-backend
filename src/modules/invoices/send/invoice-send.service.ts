/* eslint-disable @typescript-eslint/no-unsafe-assignment */
/* eslint-disable @typescript-eslint/no-unsafe-call */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/* eslint-disable @typescript-eslint/no-unsafe-argument */
/* eslint-disable @typescript-eslint/no-unsafe-return */
import { BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../../prisma/prisma.service';
import { PermissionsService } from '../../rbac/permissions.service';
import { AuditLogService } from '../../rbac/audit-log.service';
import { EmailService } from '../../email/email.service';
import { classifySmtpError } from '../../email/email-provider';
import { redactErrorText, sanitizeErrorCode } from './invoice-send.redact';
import { InvoicesService } from '../invoices.service';
import { InvoiceDocumentService } from '../invoice-document.service';
import { InvoiceExportService } from '../export/invoice-export.service';
import { markFrozen } from '../invoice-frozen.util';
import { ExportError, ExportGuard, type ExportSource } from '../export/invoice-export.core';
import { resolveTemplate } from '../../print/templates/print-templates.util';
import {
  SEND_DEFAULT_TIME_BUDGET_MS,
  buildDeliveryReportCsv,
  checkSend,
  latestPerInvoice,
  maskEmail,
  runSend,
  type ChannelStatus,
  type DeliveryPatch,
  type DeliveryRow,
  type DeliveryStore,
  type InvoiceMail,
  type MailResult,
  type NewDelivery,
  type SendCandidate,
  type SendDeps,
  type SendRequest,
} from './invoice-send.core';

const CHUNK = 100;
const SEND_ORDER_SELECT = {
  id: true, orderNumber: true, status: true, deletedAt: true, offloadedAt: true, customerEmail: true, customerName: true, total: true,
  invoice: { select: { id: true, invoiceNumber: true } },
} as const;

/** One guard per process: single flight per user + selection and a cap on concurrent bulk sends. The database (unique dedupeKey) is what protects across instances. */
const GUARD = new ExportGuard(Number(process.env.INVOICE_SEND_MAX_CONCURRENT) || 2);

/** Nest adapter: supplies the database / renderer / SMTP to the pure orchestration in invoice-send.core.ts. */
@Injectable()
export class InvoiceSendService {
  private readonly logger = new Logger(InvoiceSendService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly permissions: PermissionsService,
    private readonly auditLog: AuditLogService,
    private readonly email: EmailService,
    private readonly config: ConfigService,
    private readonly invoices: InvoicesService,
    private readonly documents: InvoiceDocumentService,
    private readonly selection: InvoiceExportService,
  ) {}

  /** Is the delivery channel configured (names of what is missing, never values)? No network. */
  channel(): ChannelStatus {
    const problems: string[] = [];
    if (!this.email.isConfigured()) problems.push('SMTP_HOST is not set');
    if (!this.config.get<string>('smtp.fromAddress')) problems.push('SMTP_FROM_ADDRESS is not set');
    return { configured: problems.length === 0, problems };
  }

  check(req: SendRequest, actorId: string | null) {
    return this.wrap(() => checkSend(req, { actorId, guard: GUARD }, this.deps(actorId)));
  }

  send(req: SendRequest, actorId: string | null) {
    return this.wrap(async () => {
      const timeBudgetMs = Number(process.env.INVOICE_SEND_TIME_BUDGET_MS) || SEND_DEFAULT_TIME_BUDGET_MS;
      const result = await runSend(req, { actorId, guard: GUARD, timeBudgetMs }, this.deps(actorId));
      const s = result.summary;
      this.logger.log(
        `invoice send ${s.source} ${s.mode} ${s.intent} batch=${s.batchId} requested=${s.requested} sent=${s.sent} already=${s.alreadySent} failed=${s.failed} unknown=${s.unknown} skipped=${s.skipped} notAttempted=${s.notAttempted} by=${actorId ?? 'unknown'}`,
      );
      return result;
    });
  }

  /** The newest delivery per invoice for the given invoice ids (list badges). Addresses are masked. */
  async deliveriesFor(invoiceIds: string[]) {
    const ids = [...new Set(invoiceIds.map((i) => String(i).trim()).filter(Boolean))];
    if (ids.length === 0) return {};
    if (ids.length > 200) throw new BadRequestException('Ask for at most 200 invoices at a time');
    const rows = (await (this.prisma as any).invoiceDelivery.findMany({ where: { invoiceId: { in: ids } }, orderBy: { createdAt: 'asc' } })) as DeliveryRow[];
    return latestPerInvoice(rows, new Date());
  }

  /** Every delivery row of one batch (masked), for the result screen after a reload. */
  async batch(batchId: string) {
    const rows = await this.batchRows(batchId);
    return {
      batchId,
      total: rows.length,
      rows: rows.map((d) => ({
        deliveryId: d.id, orderNumber: d.orderNumber, invoiceNumber: d.invoiceNumber, status: d.status, recipient: maskEmail(d.recipient),
        attempts: d.attempts, errorCode: sanitizeErrorCode(d.errorCode), errorMessage: d.errorMessage ? redactErrorText(d.errorMessage) : null, sentAt: d.sentAt ? d.sentAt.toISOString() : null,
      })),
    };
  }

  async batchReport(batchId: string) {
    const rows = await this.batchRows(batchId);
    return { filename: `invoice-delivery-report-${batchId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40)}.csv`, csv: buildDeliveryReportCsv(rows) };
  }

  private async batchRows(batchId: string): Promise<DeliveryRow[]> {
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(batchId)) throw new BadRequestException('Invalid batch id');
    const rows = (await (this.prisma as any).invoiceDelivery.findMany({ where: { batchId }, orderBy: [{ orderNumber: 'asc' }, { createdAt: 'asc' }], take: 1000 })) as DeliveryRow[];
    if (rows.length === 0) throw new NotFoundException('No deliveries were recorded for this batch');
    return rows;
  }

  /** ExportError -> the matching HTTP error, carrying code + details in the body. */
  private async wrap<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof ExportError) {
        const body = { statusCode: err.status, code: err.code, message: err.message, ...err.details };
        if (err.status === 403) throw new ForbiddenException(body);
        if (err.status === 409) throw new ConflictException(body);
        if (err.status === 400) throw new BadRequestException(body);
        throw new HttpException(body, err.status);
      }
      throw err;
    }
  }

  private deps(actorId: string | null): SendDeps {
    return {
      hasPermission: async (key) => !!actorId && (await this.permissions.userHasAnyPermission(actorId, [key])),
      channelStatus: () => this.channel(),
      verifyChannel: () => this.email.verifyConnection(),
      findIdsByFilter: (source, filter, cap) => this.selection.findIdsByFilter(source, filter, cap),
      loadCandidates: (source, ids) => this.loadCandidates(source, ids),
      issueInvoice: async (orderId) => {
        const { invoice, created } = await this.invoices.issueForOrderDetailed(orderId, { actorId, via: 'SEND' });
        return { invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber, created };
      },
      loadRecord: async (invoiceId) => (await this.invoices.findRecordsByIds([invoiceId])).get(invoiceId) ?? null,
      // the default invoice template, drawn by the ONE invoice renderer (same bytes as the download / print of that invoice)
      renderPdf: (record) => this.documents.renderOne(record, resolveTemplate('INVOICE', {})),
      storeName: async () => {
        try {
          return ((await this.invoices.resolveBusiness()) as any)?.name ?? null;
        } catch {
          return null;
        }
      },
      sendMail: (mail) => this.sendMail(mail),
      store: this.store(),
      audit: async (entry) => {
        await this.auditLog.record(entry as any);
      },
      now: () => new Date(),
      uuid: () => randomUUID(),
      log: (level, message) => (level === 'error' ? this.logger.error(message) : this.logger.warn(message)),
    };
  }

  /** One mail through the existing transactional EmailService; its throw is classified into the same outcomes the newsletter providers use. Never throws. */
  private async sendMail(mail: InvoiceMail): Promise<MailResult> {
    try {
      const res = await this.email.send({ to: mail.to, subject: mail.subject, html: mail.html, text: mail.text, attachments: mail.attachments });
      return { outcome: 'ACCEPTED', provider: 'smtp', messageId: res?.messageId };
    } catch (err) {
      const message = String((err as Error)?.message ?? '');
      if (/not configured/i.test(message)) return { outcome: 'TEMPORARY', provider: 'smtp', code: 'NOT_CONFIGURED', message: 'Email sending is not configured' };
      // EmailService throws this when nodemailer answered but accepted nobody: the server refused the recipient
      if (/did not accept the message for any recipient/i.test(message)) return { outcome: 'PERMANENT', provider: 'smtp', code: 'REJECTED', message: 'The mail server refused the recipient address' };
      const secrets = [this.config.get<string>('smtp.user'), this.config.get<string>('smtp.password')];
      const r = classifySmtpError(err, 'smtp', secrets);
      // redacted again here (the shared classifier only removes the configured secrets, not recipient addresses)
      return { outcome: r.outcome, provider: r.provider, code: sanitizeErrorCode(r.code) ?? undefined, message: redactErrorText(r.message, secrets) };
    }
  }

  private store(): DeliveryStore {
    const d = () => (this.prisma as any).invoiceDelivery;
    return {
      findByDedupeKey: async (key) => (await d().findUnique({ where: { dedupeKey: key } })) ?? null,
      findLatestFor: async (invoiceId, recipientLower) =>
        (await d().findFirst({ where: { invoiceId, recipient: { equals: recipientLower, mode: 'insensitive' } }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] })) ?? null,
      insert: async (row: NewDelivery) => {
        try {
          return { row: await d().create({ data: row }), created: true };
        } catch (err) {
          // unique dedupeKey hit: someone else owns this send
          if ((err as { code?: string })?.code === 'P2002' && row.dedupeKey) {
            const existing = await d().findUnique({ where: { dedupeKey: row.dedupeKey } });
            if (existing) return { row: existing, created: false };
          }
          throw err;
        }
      },
      claim: async (row: DeliveryRow, patch: DeliveryPatch) => {
        const r = await d().updateMany({ where: { id: row.id, status: row.status, updatedAt: row.updatedAt }, data: patch });
        if (r.count !== 1) return null;
        return (await d().findUnique({ where: { id: row.id } })) ?? null;
      },
      finish: async (id: string, patch: DeliveryPatch) => d().update({ where: { id }, data: patch }),
    };
  }

  // ------------------------------------------------------------------------------------------------ candidates
  private async loadCandidates(source: ExportSource, ids: string[]): Promise<SendCandidate[]> {
    const out: SendCandidate[] = [];
    const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
    for (let i = 0; i < ids.length; i += CHUNK) {
      const part = ids.slice(i, i + CHUNK);
      if (source === 'ORDERS') {
        const rows = await this.prisma.order.findMany({ where: { id: { in: part } }, select: SEND_ORDER_SELECT });
        for (const o of rows as any[]) {
          out.push({
            id: o.id, orderId: o.id, orderNumber: o.orderNumber, status: o.status, deletedAt: o.deletedAt, offloadedAt: o.offloadedAt,
            invoiceId: o.invoice?.id ?? null, invoiceNumber: o.invoice?.invoiceNumber ?? null,
            customerEmail: o.customerEmail ?? null, customerName: o.customerName ?? null, total: num(o.total),
          });
        }
      } else {
        const rows = await this.prisma.invoice.findMany({
          where: { id: { in: part } },
          select: {
            id: true, invoiceNumber: true, orderId: true,
            order: { select: { orderNumber: true, status: true, deletedAt: true, offloadedAt: true, customerEmail: true, customerName: true, total: true } },
          },
        });
        for (const r of rows as any[]) {
          out.push({
            id: r.id, orderId: r.orderId, orderNumber: r.order?.orderNumber ?? null, status: r.order?.status ?? 'UNKNOWN', deletedAt: r.order?.deletedAt ?? null,
            offloadedAt: r.order?.offloadedAt ?? null, invoiceId: r.id, invoiceNumber: r.invoiceNumber,
            customerEmail: r.order?.customerEmail ?? null, customerName: r.order?.customerName ?? null, total: num(r.order?.total),
          });
        }
      }
    }
    // 12CF-Final: an offloaded order's issued invoice is sendable only when it is a frozen snapshot (see invoice-frozen.util.ts)
    return markFrozen(this.prisma, out);
  }
}
