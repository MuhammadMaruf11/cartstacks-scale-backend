/**
 * 12CC - invoice export orchestration, shared by BOTH entry points (All Orders and Invoice Management).
 *
 * Dependency free on purpose (no Nest, no Prisma, no pdfkit): the Nest service is a thin adapter that supplies `ExportDeps`, so every
 * rule below runs under plain `node --test` against an in-memory fake.
 *
 * Guarantees
 *  - ONE selection resolver, ONE classifier, ONE render path (ExportDeps.renderCombined / renderOne = InvoiceDocumentService, the
 *    same code the single invoice download and the bulk print use).
 *  - "all matching the filters" is resolved with a single un-paged query by the adapter, so paging can never drop or repeat a row;
 *    the result is re-checked here (distinct ids, requested = included + problems) and an inconsistency is an error, never a shrug.
 *  - Nothing is skipped silently: every requested record is either exported or listed with a reason. If anything is skipped the
 *    caller must acknowledge it (409 PROBLEMS_UNACKNOWLEDGED) and a ZIP carries EXPORT-REPORT.txt.
 *  - Duplicate / concurrent protection: ExportGuard (single flight per user + selection, global concurrency cap, requestId replay)
 *    on top of the database guarantee that an order can hold only one invoice (issueInvoiceOnce, unique orderId).
 *  - Permissions are enforced here (requiredPermissions + authorize), i.e. on the backend, whatever the UI showed.
 */
import { createHash } from 'node:crypto';
import { createZip } from '../../order-offloading/offload.zip';
import { OFFLOADED_NO_SNAPSHOT_REASON } from '../invoice-frozen.util';
import { classifyPrintable, uniqueOrderIds } from '../../print/print-rules.util';

export const EXPORT_MAX_INVOICES = 500;
export const PREVIEW_MAX_INVOICES = 10;
export const EXPORT_FORMATS = ['COMBINED_PDF', 'SEPARATE_ZIP', 'PRINT'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];
export const EXPORT_SOURCES = ['ORDERS', 'INVOICES'] as const;
export type ExportSource = (typeof EXPORT_SOURCES)[number];

export type ProblemCode =
  | 'NOT_FOUND'
  | 'ORDER_DELETED'
  | 'ORDER_OFFLOADED'
  | 'NOT_INVOICEABLE'
  | 'NO_PERMISSION_TO_ISSUE'
  | 'NOT_ISSUED_PREVIEW'
  | 'ISSUE_FAILED'
  | 'RECORD_MISSING'
  | 'RENDER_FAILED';

export interface ExportProblem {
  /** the id the caller sent / the list returned (order id for source ORDERS, invoice id for INVOICES) */
  id: string;
  orderNumber: string | null;
  invoiceNumber: string | null;
  code: ProblemCode;
  reason: string;
}

export class ExportError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown>;
  constructor(status: number, code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ExportError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface ExportRequest {
  source: ExportSource;
  ids?: string[];
  filter?: Record<string, unknown>;
  /** the matching count the user saw; a different live count is refused (409 SELECTION_CHANGED) instead of exporting a surprise */
  expectedTotal?: number;
  format: ExportFormat;
  templateId?: string;
  paper?: string;
  customWidthMm?: number;
  customHeightMm?: number;
  /** client-generated id of this click: a repeat of an already completed request writes no second print log */
  requestId?: string;
  /** the caller saw the list of records that will be skipped and agrees */
  acknowledgeSkipped?: boolean;
}

/** One order / invoice as the adapter loaded it (the same shape for both sources). */
export interface Candidate {
  /** the requested id (order id or invoice id) */
  id: string;
  orderId: string;
  orderNumber: string | null;
  status: string;
  deletedAt?: Date | string | null;
  offloadedAt?: Date | string | null;
  /** 12CF-Final: set for offloaded orders that have an invoice: does that invoice carry a frozen snapshot? (undefined = not checked = treated as frozen) */
  invoiceFrozen?: boolean;
  invoiceId: string | null;
  invoiceNumber: string | null;
}

export interface ResolvedTemplateLite {
  template: { id: string };
  paper: { id: string };
}

export interface ExportDeps {
  hasPermission(key: string): Promise<boolean>;
  /** every id matching the filter (single un-paged query); throws ExportError when more than `cap` match */
  findIdsByFilter(source: ExportSource, filter: Record<string, unknown>, cap: number): Promise<{ ids: string[]; total: number }>;
  /** candidates for the ids; ids that do not exist are simply absent from the result */
  loadCandidates(source: ExportSource, ids: string[]): Promise<Candidate[]>;
  /** idempotent: reuses the invoice a concurrent request created. */
  issueInvoice(orderId: string): Promise<{ invoiceId: string; invoiceNumber: string; created: boolean }>;
  /** full invoice records (same shape InvoicesService.findOne returns), keyed by invoice id */
  loadRecords(invoiceIds: string[]): Promise<Map<string, any>>;
  resolveTemplate(templateId: string | undefined, paper: string | undefined, custom: { w?: number; h?: number }): ResolvedTemplateLite;
  renderCombined(records: any[], tpl: ResolvedTemplateLite): Promise<Buffer>;
  renderOne(record: any, tpl: ResolvedTemplateLite): Promise<Buffer>;
  recordPrint(rows: Array<{ batchId: string; orderId: string; orderNumber: string }>): Promise<void>;
  audit(entry: Record<string, unknown>): Promise<void>;
  now(): Date;
  uuid(): string;
}

export interface ExportContext {
  actorId: string | null;
  guard: ExportGuard;
}

export interface ExportSummary {
  source: ExportSource;
  mode: 'ids' | 'filter';
  format: ExportFormat;
  /** how many records matched / were selected (after de-duplication) */
  requested: number;
  included: number;
  issuedNow: number;
  skipped: number;
  duplicatesIgnored: number;
  templateId: string;
  paper: string;
}

export interface ExportCheck extends Omit<ExportSummary, 'format' | 'templateId' | 'paper' | 'issuedNow' | 'included'> {
  /** records that will be in the file (existing invoices + ones that will be issued) */
  exportable: number;
  /** of those, how many have no invoice yet and will be issued by the export */
  willIssue: number;
  problems: ExportProblem[];
  /** true when `expectedTotal` was sent and differs from the live matching count */
  selectionChanged: boolean;
  limits: { maxInvoices: number; maxPreview: number };
}

export interface ExportResult {
  buffer: Buffer;
  contentType: 'application/pdf' | 'application/zip';
  filename: string;
  inline: boolean;
  summary: ExportSummary;
  problems: ExportProblem[];
  replay: boolean;
}

// ------------------------------------------------------------------------------------------------ guard (duplicates / concurrency)
export class ExportGuard {
  private readonly inFlight = new Set<string>();
  private readonly done = new Map<string, number>();
  private readonly maxConcurrent: number;
  private readonly doneTtlMs: number;
  private readonly clock: () => number;
  constructor(maxConcurrent = 3, doneTtlMs = 10 * 60_000, clock: () => number = () => Date.now()) {
    this.maxConcurrent = maxConcurrent;
    this.doneTtlMs = doneTtlMs;
    this.clock = clock;
  }
  /** Same user + same selection + same options already running => 409 (a double click / retry loop); too many at once => 429. */
  acquire(key: string): () => void {
    if (this.inFlight.has(key)) {
      throw new ExportError(409, 'EXPORT_IN_PROGRESS', 'This export is already running. Wait for it to finish instead of starting it again.');
    }
    if (this.inFlight.size >= this.maxConcurrent) {
      throw new ExportError(429, 'EXPORT_BUSY', 'The server is busy with other invoice exports. Please try again in a moment.');
    }
    this.inFlight.add(key);
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.inFlight.delete(key);
      }
    };
  }
  /** true when this requestId (of this user) already completed recently */
  isReplay(actorId: string | null, requestId?: string): boolean {
    if (!requestId) return false;
    this.sweep();
    return this.done.has(`${actorId ?? '-'}:${requestId}`);
  }
  markDone(actorId: string | null, requestId?: string) {
    if (!requestId) return;
    this.sweep();
    this.done.set(`${actorId ?? '-'}:${requestId}`, this.clock());
    if (this.done.size > 2000) this.done.delete(this.done.keys().next().value as string);
  }
  private sweep() {
    const cutoff = this.clock() - this.doneTtlMs;
    for (const [k, t] of this.done) if (t < cutoff) this.done.delete(k);
  }
  get running() {
    return this.inFlight.size;
  }
}

function stable(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stable);
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .filter(([, x]) => x !== undefined && x !== null && x !== '')
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, x]) => [k, stable(x)]),
    );
  }
  return v;
}

/** Identity of "this user asked for this selection in this form" (requestId and acknowledgement are NOT part of it). */
export function selectionFingerprint(actorId: string | null, req: ExportRequest): string {
  const ids = Array.isArray(req.ids) ? [...new Set(req.ids.map(String))].sort() : undefined;
  const body = JSON.stringify(
    stable({ a: actorId, s: req.source, ids, f: req.filter, fmt: req.format, t: req.templateId, p: req.paper, w: req.customWidthMm, h: req.customHeightMm }),
  );
  return createHash('sha256').update(body).digest('hex');
}

// ------------------------------------------------------------------------------------------------ permissions
/** Every permission the request needs, derived from the REQUEST (source / format), checked server side. */
export function requiredPermissions(req: Pick<ExportRequest, 'source' | 'format'>, opts: { preview?: boolean } = {}): string[] {
  const need = new Set<string>(['invoices.export']);
  need.add(req.source === 'ORDERS' ? 'orders.view' : 'invoices.view');
  if (!opts.preview && req.format === 'PRINT') {
    need.add('invoices.print');
    if (req.source === 'ORDERS') need.add('orders.print');
  }
  return [...need];
}

async function authorize(req: ExportRequest, deps: ExportDeps, opts: { preview?: boolean } = {}) {
  const missing: string[] = [];
  for (const key of requiredPermissions(req, opts)) if (!(await deps.hasPermission(key))) missing.push(key);
  if (missing.length) throw new ExportError(403, 'PERMISSION_DENIED', `PERMISSION_DENIED: missing [${missing.join(', ')}]`, { missing });
}

// ------------------------------------------------------------------------------------------------ selection
export interface Selection {
  ids: string[];
  mode: 'ids' | 'filter';
  matching: number;
  duplicatesIgnored: number;
}

export async function resolveSelection(req: ExportRequest, deps: ExportDeps): Promise<Selection> {
  if (!(EXPORT_SOURCES as readonly string[]).includes(req.source)) throw new ExportError(400, 'BAD_SOURCE', 'Unknown export source');
  if (!(EXPORT_FORMATS as readonly string[]).includes(req.format)) throw new ExportError(400, 'BAD_FORMAT', 'Unknown export format');
  const hasIds = Array.isArray(req.ids) && req.ids.length > 0;
  const hasFilter = req.filter !== undefined && req.filter !== null;
  if (hasIds && hasFilter) throw new ExportError(400, 'BAD_SELECTION', 'Send either the selected ids or a filter, not both.');
  if (!hasIds && !hasFilter) throw new ExportError(400, 'NOTHING_SELECTED', 'Select at least one record, or send a filter.');
  if (hasIds) {
    const raw = req.ids as unknown[];
    const ids = uniqueOrderIds(raw);
    if (ids.length === 0) throw new ExportError(400, 'NOTHING_SELECTED', 'Select at least one record.');
    if (ids.length > EXPORT_MAX_INVOICES) {
      throw new ExportError(400, 'TOO_MANY', `You selected ${ids.length} records; one export holds at most ${EXPORT_MAX_INVOICES}. Select fewer, or export in batches.`);
    }
    return { ids, mode: 'ids', matching: ids.length, duplicatesIgnored: raw.length - ids.length };
  }
  const found = await deps.findIdsByFilter(req.source, req.filter as Record<string, unknown>, EXPORT_MAX_INVOICES);
  const ids = uniqueOrderIds(found.ids);
  if (ids.length !== found.ids.length) {
    throw new ExportError(500, 'EXPORT_INCONSISTENT', 'The filter resolved to repeated records; nothing was exported.');
  }
  if (ids.length === 0) throw new ExportError(400, 'NO_MATCH', 'No records match these filters.');
  return { ids, mode: 'filter', matching: ids.length, duplicatesIgnored: 0 };
}

// ------------------------------------------------------------------------------------------------ classification
export interface Classified {
  ready: Candidate[]; // has an invoice
  willIssue: Candidate[]; // no invoice yet, may be issued by this caller
  problems: ExportProblem[];
}

const problem = (id: string, c: Candidate | null, code: ProblemCode, reason: string): ExportProblem => ({
  id,
  orderNumber: c?.orderNumber ?? null,
  invoiceNumber: c?.invoiceNumber ?? null,
  code,
  reason,
});

/**
 * Judges every requested id exactly once, in request order. An id with no candidate is NOT_FOUND. The reasons reuse the print
 * rules (classifyPrintable), so the export, the print and "generate invoices" can never disagree about an order.
 */
export function classifyCandidates(ids: string[], found: Candidate[], opts: { canIssue: boolean; mayIssue: boolean }): Classified {
  const byId = new Map(found.map((c) => [c.id, c]));
  const out: Classified = { ready: [], willIssue: [], problems: [] };
  for (const id of ids) {
    const c = byId.get(id) ?? null;
    if (!c) {
      out.problems.push(problem(id, null, 'NOT_FOUND', 'Not found (it may have been deleted)'));
      continue;
    }
    if (c.deletedAt) {
      out.problems.push(problem(id, c, 'ORDER_DELETED', 'The order is deleted; restore it first'));
      continue;
    }
    if (c.offloadedAt) {
      // 12CF-Final: an ISSUED invoice stays exportable after the order is offloaded (immutable snapshot); see invoice-frozen.util.ts.
      if (c.invoiceId && c.invoiceFrozen !== false) {
        out.ready.push(c);
        continue;
      }
      out.problems.push(
        problem(id, c, 'ORDER_OFFLOADED', c.invoiceId ? OFFLOADED_NO_SNAPSHOT_REASON : 'The order is offloaded (its items are in an archive package) and has no invoice; restore it first'),
      );
      continue;
    }
    if (c.invoiceId) {
      out.ready.push(c);
      continue;
    }
    const verdict = classifyPrintable('INVOICE', { status: c.status, deletedAt: c.deletedAt, offloadedAt: c.offloadedAt, hasInvoice: false });
    if (!verdict.ok) {
      out.problems.push(problem(id, c, 'NOT_INVOICEABLE', verdict.reason));
    } else if (!opts.mayIssue) {
      out.problems.push(problem(id, c, 'NOT_ISSUED_PREVIEW', 'No invoice has been issued yet, so there is nothing to preview. Exporting will issue it.'));
    } else if (!opts.canIssue) {
      out.problems.push(problem(id, c, 'NO_PERMISSION_TO_ISSUE', 'This order has no invoice yet and you do not have permission to issue one (invoices.manage)'));
    } else {
      out.willIssue.push(c);
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ filenames / report
const safeName = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'invoice';

export function exportFilename(format: ExportFormat, includedInvoiceNumbers: string[], now: Date): string {
  const stamp = now.toISOString().slice(0, 16).replace(/[-:T]/g, '');
  if (format === 'SEPARATE_ZIP') return `invoices-${stamp}.zip`;
  if (includedInvoiceNumbers.length === 1) return `${safeName(includedInvoiceNumbers[0])}.pdf`;
  return `invoices-${stamp}.pdf`;
}

/** Unique, zip-safe entry names: the invoice number, with -2, -3 ... if two ever collide. */
export function zipEntryNames(invoiceNumbers: string[]): string[] {
  const used = new Set<string>();
  return invoiceNumbers.map((n) => {
    const base = safeName(n);
    let name = `${base}.pdf`;
    for (let i = 2; used.has(name.toLowerCase()); i++) name = `${base}-${i}.pdf`;
    used.add(name.toLowerCase());
    return name;
  });
}

export function buildReport(summary: ExportSummary, problems: ExportProblem[], now: Date): string {
  const lines = [
    'INVOICE EXPORT REPORT',
    `Created: ${now.toISOString()}`,
    `Source: ${summary.source === 'ORDERS' ? 'All Orders' : 'Invoice Management'} (${summary.mode === 'filter' ? 'all records matching the filters' : 'selected records'})`,
    `Requested: ${summary.requested}`,
    `Exported: ${summary.included}${summary.issuedNow ? ` (${summary.issuedNow} invoice${summary.issuedNow === 1 ? '' : 's'} issued by this export)` : ''}`,
    `NOT exported: ${summary.skipped}`,
  ];
  if (summary.duplicatesIgnored) lines.push(`Repeated ids ignored: ${summary.duplicatesIgnored}`);
  if (problems.length) {
    lines.push('', 'Records that were NOT exported:');
    for (const p of problems) lines.push(`- ${p.orderNumber ?? p.invoiceNumber ?? p.id}: ${p.reason} [${p.code}]`);
  }
  return lines.join('\n') + '\n';
}

// ------------------------------------------------------------------------------------------------ check (dry run)
export async function checkExport(req: ExportRequest, ctx: ExportContext, deps: ExportDeps): Promise<ExportCheck> {
  await authorize(req, deps);
  const sel = await resolveSelection(req, deps);
  const canIssue = req.source === 'ORDERS' ? await deps.hasPermission('invoices.manage') : false;
  const found = await deps.loadCandidates(req.source, sel.ids);
  const c = classifyCandidates(sel.ids, found, { canIssue, mayIssue: true });
  return {
    source: req.source,
    mode: sel.mode,
    requested: sel.ids.length,
    matching: sel.matching,
    duplicatesIgnored: sel.duplicatesIgnored,
    exportable: c.ready.length + c.willIssue.length,
    willIssue: c.willIssue.length,
    skipped: c.problems.length,
    problems: c.problems,
    selectionChanged: sel.mode === 'filter' && req.expectedTotal !== undefined && req.expectedTotal !== sel.matching,
    limits: { maxInvoices: EXPORT_MAX_INVOICES, maxPreview: PREVIEW_MAX_INVOICES },
  } as ExportCheck;
}

// ------------------------------------------------------------------------------------------------ run
export interface RunOptions {
  /** preview: no invoice is issued, no print log / audit row is written, at most PREVIEW_MAX_INVOICES, always one inline PDF */
  preview?: boolean;
}

export async function runExport(req: ExportRequest, ctx: ExportContext, deps: ExportDeps, opts: RunOptions = {}): Promise<ExportResult> {
  const preview = !!opts.preview;
  const effective: ExportRequest = preview ? { ...req, format: 'COMBINED_PDF' } : req;
  await authorize(effective, deps, { preview });

  const release = ctx.guard.acquire(selectionFingerprint(ctx.actorId, { ...effective, ...(preview ? { format: 'PRINT' as ExportFormat } : {}) }));
  try {
    const tpl = deps.resolveTemplate(req.templateId, req.paper, { w: req.customWidthMm, h: req.customHeightMm });
    const sel = await resolveSelection(effective, deps);
    if (sel.mode === 'filter' && req.expectedTotal !== undefined && req.expectedTotal !== sel.matching) {
      throw new ExportError(
        409,
        'SELECTION_CHANGED',
        `The number of matching records changed from ${req.expectedTotal} to ${sel.matching} since you looked. Review the selection and confirm again.`,
        { expected: req.expectedTotal, actual: sel.matching },
      );
    }
    if (preview && sel.ids.length > PREVIEW_MAX_INVOICES) {
      throw new ExportError(400, 'PREVIEW_TOO_MANY', `A preview shows at most ${PREVIEW_MAX_INVOICES} invoices; select fewer to preview.`);
    }

    const canIssue = !preview && req.source === 'ORDERS' ? await deps.hasPermission('invoices.manage') : false;
    const found = await deps.loadCandidates(req.source, sel.ids);
    const cls = classifyCandidates(sel.ids, found, { canIssue, mayIssue: !preview });
    const problems: ExportProblem[] = [...cls.problems];

    const mustAcknowledge = (list: ExportProblem[]) => {
      if (list.length && !req.acknowledgeSkipped) {
        throw new ExportError(409, 'PROBLEMS_UNACKNOWLEDGED', `${list.length} of ${sel.ids.length} records cannot be exported. Review them and confirm to export the rest.`, {
          problems: list,
          requested: sel.ids.length,
        });
      }
    };
    mustAcknowledge(problems);

    // 1) issue the missing invoices (idempotent: a concurrent export that issues the same order first is reused, never duplicated)
    const invoiceIdOf = new Map<string, { invoiceId: string; invoiceNumber: string }>();
    for (const c of cls.ready) invoiceIdOf.set(c.id, { invoiceId: c.invoiceId as string, invoiceNumber: c.invoiceNumber as string });
    let issuedNow = 0;
    for (const c of cls.willIssue) {
      try {
        const r = await deps.issueInvoice(c.orderId);
        invoiceIdOf.set(c.id, { invoiceId: r.invoiceId, invoiceNumber: r.invoiceNumber });
        if (r.created) issuedNow++;
      } catch (err) {
        problems.push(problem(c.id, c, 'ISSUE_FAILED', (err as Error)?.message || 'Could not issue the invoice, please retry'));
      }
    }
    mustAcknowledge(problems);

    // 2) load the records in REQUEST order (one id => one invoice; repeated invoice ids are impossible, and checked)
    const order = sel.ids.filter((id) => invoiceIdOf.has(id));
    const records = await deps.loadRecords(order.map((id) => (invoiceIdOf.get(id) as { invoiceId: string }).invoiceId));
    let included: Array<{ id: string; candidate: Candidate | undefined; record: any; invoiceNumber: string }> = [];
    const byId = new Map(found.map((c) => [c.id, c]));
    for (const id of order) {
      const inv = invoiceIdOf.get(id) as { invoiceId: string; invoiceNumber: string };
      const rec = records.get(inv.invoiceId);
      if (!rec) problems.push(problem(id, byId.get(id) ?? null, 'RECORD_MISSING', 'The invoice record could not be loaded'));
      else included.push({ id, candidate: byId.get(id), record: rec, invoiceNumber: inv.invoiceNumber });
    }
    mustAcknowledge(problems);

    // 3) render. Combined / print: one PDF. Zip: one PDF per invoice. A record that cannot be rendered is reported, never dropped.
    const now = deps.now();
    let buffer: Buffer;
    const attach = (id: string, err: unknown) =>
      problems.push(problem(id, byId.get(id) ?? null, 'RENDER_FAILED', `Could not draw the PDF: ${(err as Error)?.message || 'unknown error'}`));

    if (req.format === 'SEPARATE_ZIP' && !preview) {
      const files: Array<{ item: (typeof included)[number]; data: Buffer }> = [];
      for (const item of included) {
        try {
          files.push({ item, data: await deps.renderOne(item.record, tpl) });
        } catch (err) {
          attach(item.id, err);
        }
      }
      mustAcknowledge(problems.filter((p) => p.code === 'RENDER_FAILED'));
      included = files.map((f) => f.item);
      const summaryNow = summarise();
      const names = zipEntryNames(files.map((f) => f.item.invoiceNumber));
      const entries = files.map((f, i) => ({ name: names[i], data: f.data }));
      if (problems.length) entries.push({ name: 'EXPORT-REPORT.txt', data: Buffer.from(buildReport(summaryNow, problems, now), 'utf8') });
      if (entries.length === 0) throw new ExportError(422, 'NOTHING_EXPORTED', 'None of the selected records could be exported.', { problems });
      buffer = createZip(entries, now);
    } else {
      if (included.length === 0) throw new ExportError(422, 'NOTHING_EXPORTED', 'None of the selected records could be exported.', { problems });
      try {
        buffer = await deps.renderCombined(included.map((i) => i.record), tpl);
      } catch (batchErr) {
        // find the offender(s) instead of failing blind
        const good: typeof included = [];
        for (const item of included) {
          try {
            await deps.renderOne(item.record, tpl);
            good.push(item);
          } catch (err) {
            attach(item.id, err);
          }
        }
        if (good.length === included.length) {
          throw new ExportError(500, 'RENDER_FAILED', `Could not create the PDF: ${(batchErr as Error)?.message || 'unknown error'}`);
        }
        mustAcknowledge(problems.filter((p) => p.code === 'RENDER_FAILED'));
        included = good;
        if (included.length === 0) throw new ExportError(422, 'NOTHING_EXPORTED', 'None of the selected records could be exported.', { problems });
        buffer = await deps.renderCombined(included.map((i) => i.record), tpl);
      }
    }

    function summarise(): ExportSummary {
      return {
        source: req.source,
        mode: sel.mode,
        format: effective.format,
        requested: sel.ids.length,
        included: included.length,
        issuedNow,
        skipped: problems.length,
        duplicatesIgnored: sel.duplicatesIgnored,
        templateId: tpl.template.id,
        paper: tpl.paper.id,
      };
    }
    const summary = summarise();

    // 4) invariants: nothing lost, nothing repeated
    const includedIds = new Set(included.map((i) => i.id));
    const invoiceNumbers = included.map((i) => i.invoiceNumber);
    const problemIds = new Set(problems.map((p) => p.id));
    if (
      includedIds.size !== included.length ||
      new Set(invoiceNumbers).size !== invoiceNumbers.length ||
      problemIds.size !== problems.length ||
      included.length + problems.length !== sel.ids.length ||
      sel.ids.some((id) => includedIds.has(id) === problemIds.has(id))
    ) {
      throw new ExportError(500, 'EXPORT_INCONSISTENT', 'The export did not add up (a record was lost or repeated); nothing was delivered.');
    }

    // 5) record the work (only after the document exists; a replay of a finished request writes no second print log)
    const replay = !preview && ctx.guard.isReplay(ctx.actorId, req.requestId);
    if (!preview) {
      if (!replay && req.format === 'PRINT') {
        const batchId = deps.uuid();
        await deps.recordPrint(included.map((i) => ({ batchId, orderId: i.candidate?.orderId ?? '', orderNumber: i.candidate?.orderNumber ?? '' })));
      }
      await deps.audit({
        actorId: ctx.actorId,
        action: 'invoice.bulk_export',
        module: 'invoices',
        entityId: null,
        after: {
          ...summary,
          requestId: req.requestId ?? null,
          replay,
          // counts and filter KEYS only: a search text can be a customer's phone number
          filterKeys: sel.mode === 'filter' ? Object.keys(req.filter ?? {}) : undefined,
          skippedReasons: problems.length ? [...new Set(problems.map((p) => p.code))] : undefined,
        },
      });
      ctx.guard.markDone(ctx.actorId, req.requestId);
    }

    const isZip = req.format === 'SEPARATE_ZIP' && !preview;
    return {
      buffer,
      contentType: isZip ? 'application/zip' : 'application/pdf',
      filename: preview ? `preview-${exportFilename('COMBINED_PDF', invoiceNumbers, now)}` : exportFilename(effective.format, invoiceNumbers, now),
      inline: preview || effective.format === 'PRINT',
      summary,
      problems,
      replay,
    };
  } finally {
    release();
  }
}
