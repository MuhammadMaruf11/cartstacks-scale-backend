/**
 * 12CE - bulk invoice SENDING (email), shared by BOTH entry points (All Orders: source ORDERS, Invoice Management: source INVOICES).
 *
 * Dependency free on purpose (no Nest, no Prisma, no pdfkit, no nodemailer): the Nest service is a thin adapter that supplies
 * `SendDeps`, so every rule below runs under plain `node --test` against an in-memory fake.
 *
 * Guarantees
 *  - No fake success. A record is reported SENT only when the SMTP server ACCEPTED the message. A provider that may have accepted
 *    it (timeout while the body was in flight, a process that died mid-send) is UNKNOWN and is never re-sent automatically.
 *  - Delivery configuration is validated BEFORE anything is written (not configured => 409, unreachable / bad credentials => 503),
 *    and every recipient is validated per record (missing / malformed address => a named problem, nothing sent).
 *  - Duplicate sends are prevented by the database: one delivery row per (invoice, recipient) with a UNIQUE dedupeKey. A second send of
 *    the same invoice to the same address is ALREADY_SENT unless the caller deliberately resends (new key = invoice + address +
 *    requestId, so a retried HTTP request of the same resend still cannot send twice). A failed row is retried on the SAME row.
 *  - Nothing is skipped silently: every requested record ends in exactly one result row (checked as an invariant), and the batch
 *    can be partial (time budget) without losing anything: the records not reached are reported NOT_ATTEMPTED and can be sent again.
 *  - The same eligibility rules as export / print / generate (classifyCandidates): deleted, offloaded and not-yet-invoiceable
 *    orders cannot be sent, and a missing invoice is only issued for a caller who holds invoices.manage.
 *  - Permissions are enforced HERE (requiredPermissions + authorize), i.e. on the backend, whatever the UI showed.
 */
import { createHash } from 'node:crypto';
import { redactErrorText, sanitizeErrorCode } from './invoice-send.redact';
import { escapeHtml } from '../../../common/utils/html-escape.util';
import { uniqueOrderIds } from '../../print/print-rules.util';
import {
  ExportError,
  ExportGuard,
  classifyCandidates,
  type Candidate,
  type ExportProblem,
  type ExportSource,
  EXPORT_SOURCES,
} from '../export/invoice-export.core';

export const SEND_MAX_RECORDS = 500;
export const SEND_DEFAULT_TIME_BUDGET_MS = 45_000;
/** A SENDING row older than this belongs to a process that died mid-send: its outcome is unknown. */
export const SENDING_STALE_MS = 15 * 60_000;
export const SEND_INTENTS = ['SEND', 'RETRY'] as const;
export type SendIntent = (typeof SEND_INTENTS)[number];

export type DeliveryStatus = 'SENDING' | 'SENT' | 'FAILED' | 'UNKNOWN';
export type SendOutcome = 'SENT' | 'FAILED' | 'UNKNOWN' | 'ALREADY_SENT' | 'IN_PROGRESS' | 'SKIPPED' | 'NOT_ATTEMPTED';

export type SendProblemCode =
  | ExportProblem['code']
  | 'NO_EMAIL'
  | 'INVALID_EMAIL'
  | 'NOT_FAILED';

export interface SendRequest {
  source: ExportSource;
  ids?: string[];
  filter?: Record<string, unknown>;
  /** the matching count the user saw; a different live count is refused (409 SELECTION_CHANGED) */
  expectedTotal?: number;
  /** SEND (default) or RETRY: RETRY only touches records whose latest delivery FAILED (or UNKNOWN with confirmUnknown) */
  intent?: SendIntent;
  /** deliberately send again although this invoice was already sent to this address */
  resend?: boolean;
  /** the caller accepts that an UNKNOWN delivery may already have reached the customer */
  confirmUnknown?: boolean;
  /** one id per click (client generated, required): a retried HTTP request can never send twice */
  requestId: string;
  /** groups the calls of one logical send (a continuation after a partial run keeps it); generated when absent */
  batchId?: string;
}

export interface SendCandidate extends Candidate {
  customerEmail: string | null;
  customerName: string | null;
  total: number | null;
}

export interface DeliveryRow {
  id: string;
  batchId: string;
  invoiceId: string;
  orderId: string;
  invoiceNumber: string;
  orderNumber: string;
  channel: string;
  recipient: string;
  dedupeKey: string | null;
  status: DeliveryStatus;
  attempts: number;
  providerId: string | null;
  providerMessageId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  requestedById: string | null;
  requestId: string | null;
  createdAt: Date;
  updatedAt: Date;
  lastAttemptAt: Date | null;
  sentAt: Date | null;
}

export type NewDelivery = Pick<
  DeliveryRow,
  'batchId' | 'invoiceId' | 'orderId' | 'invoiceNumber' | 'orderNumber' | 'recipient' | 'dedupeKey' | 'requestedById' | 'requestId'
> & { status: 'SENDING'; attempts: 1; lastAttemptAt: Date };

export interface DeliveryPatch {
  status?: DeliveryStatus;
  attempts?: number;
  providerId?: string | null;
  providerMessageId?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  requestedById?: string | null;
  requestId?: string | null;
  batchId?: string;
  lastAttemptAt?: Date | null;
  sentAt?: Date | null;
}

export interface DeliveryStore {
  findByDedupeKey(key: string): Promise<DeliveryRow | null>;
  /** the newest delivery row of this invoice to this (lower-cased) address, whatever its key */
  findLatestFor(invoiceId: string, recipientLower: string): Promise<DeliveryRow | null>;
  /** INSERT guarded by the unique dedupeKey: created=false returns the row that already holds the key (a concurrent request won) */
  insert(row: NewDelivery): Promise<{ row: DeliveryRow; created: boolean }>;
  /** optimistic claim: applies the patch only if the row still has the status AND updatedAt the caller saw; null = someone else changed it */
  claim(row: DeliveryRow, patch: DeliveryPatch): Promise<DeliveryRow | null>;
  finish(id: string, patch: DeliveryPatch): Promise<DeliveryRow>;
}

export type MailOutcome = 'ACCEPTED' | 'TEMPORARY' | 'PERMANENT' | 'AUTH' | 'UNKNOWN';
export interface MailResult {
  outcome: MailOutcome;
  provider?: string;
  messageId?: string;
  code?: string;
  /** already redacted by the adapter */
  message?: string;
}

export interface InvoiceMail {
  to: string;
  subject: string;
  html: string;
  text: string;
  attachments: Array<{ filename: string; content: Buffer; contentType: string }>;
}

export interface ChannelStatus {
  configured: boolean;
  /** variable NAMES / problems only, never values */
  problems: string[];
}

export interface SendDeps {
  hasPermission(key: string): Promise<boolean>;
  channelStatus(): ChannelStatus;
  /** a real handshake with the provider (no mail is sent); called once per run */
  verifyChannel(): Promise<{ ok: boolean; code?: string }>;
  findIdsByFilter(source: ExportSource, filter: Record<string, unknown>, cap: number): Promise<{ ids: string[]; total: number }>;
  loadCandidates(source: ExportSource, ids: string[]): Promise<SendCandidate[]>;
  /** idempotent (unique orderId): reuses the invoice a concurrent request created */
  issueInvoice(orderId: string): Promise<{ invoiceId: string; invoiceNumber: string; created: boolean }>;
  loadRecord(invoiceId: string): Promise<any | null>;
  renderPdf(record: any): Promise<Buffer>;
  storeName(): Promise<string | null>;
  sendMail(mail: InvoiceMail): Promise<MailResult>;
  store: DeliveryStore;
  audit(entry: Record<string, unknown>): Promise<void>;
  now(): Date;
  uuid(): string;
  /** monotonic-ish millisecond clock for the time budget (test seam) */
  clock?(): number;
  log?(level: 'warn' | 'error', message: string): void;
}

export interface SendContext {
  actorId: string | null;
  guard: ExportGuard;
  timeBudgetMs?: number;
}

// ------------------------------------------------------------------------------------------------ permissions
/** Every permission the request needs, derived from the REQUEST (source), checked server side. Issuing a missing invoice is checked per record. */
export function requiredPermissions(req: Pick<SendRequest, 'source'>): string[] {
  return ['invoices.send', req.source === 'ORDERS' ? 'orders.view' : 'invoices.view'];
}

async function authorize(req: SendRequest, deps: SendDeps) {
  const missing: string[] = [];
  for (const key of requiredPermissions(req)) if (!(await deps.hasPermission(key))) missing.push(key);
  if (missing.length) throw new ExportError(403, 'PERMISSION_DENIED', `PERMISSION_DENIED: missing [${missing.join(', ')}]`, { missing });
}

// ------------------------------------------------------------------------------------------------ recipient
export type RecipientCheck = { ok: true; email: string; lower: string } | { ok: false; code: 'NO_EMAIL' | 'INVALID_EMAIL'; reason: string };

const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.[A-Za-z]{2,63}$/;

/** One plain address. Anything that could smuggle a second recipient or a header (comma, semicolon, space, angle brackets, CR / LF) is refused. */
export function validateRecipient(raw: unknown): RecipientCheck {
  if (raw === null || raw === undefined || String(raw).trim() === '') {
    return { ok: false, code: 'NO_EMAIL', reason: 'The order has no customer email address' };
  }
  const email = String(raw).trim();
  const [local = '', domain = ''] = email.split('@');
  if (
    email.length > 254 ||
    local.length === 0 ||
    local.length > 64 ||
    domain.length > 253 ||
    email.split('@').length !== 2 ||
    local.startsWith('.') ||
    local.endsWith('.') ||
    email.includes('..') ||
    !EMAIL_RE.test(email)
  ) {
    return { ok: false, code: 'INVALID_EMAIL', reason: 'The customer email address is not a valid single address' };
  }
  return { ok: true, email, lower: email.toLowerCase() };
}

/** j***@example.com : enough for an admin to recognise the address, nothing a report leak could use. */
export function maskEmail(email: string | null | undefined): string | null {
  if (!email) return null;
  const at = email.lastIndexOf('@');
  if (at < 1) return '***';
  return `${email[0]}***${email.slice(at)}`;
}

// ------------------------------------------------------------------------------------------------ keys + decision
export const sendKey = (invoiceId: string, recipientLower: string) => `invoice-send:${invoiceId}:${recipientLower}`;
export const resendKey = (invoiceId: string, recipientLower: string, requestId: string) => `invoice-resend:${invoiceId}:${recipientLower}:${requestId}`;

export type Decision =
  | { kind: 'SEND_NEW' }
  | { kind: 'RESEND'; row: DeliveryRow }
  | { kind: 'RETRY'; row: DeliveryRow }
  | { kind: 'RETRY_UNKNOWN'; row: DeliveryRow }
  | { kind: 'ALREADY_SENT'; row: DeliveryRow }
  | { kind: 'IN_PROGRESS'; row: DeliveryRow }
  | { kind: 'UNKNOWN_BLOCKED'; row: DeliveryRow }
  | { kind: 'NOT_FAILED'; row: DeliveryRow | null }
  | { kind: 'NOT_RETRYABLE'; row: DeliveryRow; reason: string };

/** The state of an existing row as the rest of the code reads it: a SENDING row that is too old is an UNKNOWN one. */
export function effectiveStatus(row: DeliveryRow, now: Date, staleMs = SENDING_STALE_MS): DeliveryStatus {
  return row.status === 'SENDING' && now.getTime() - row.updatedAt.getTime() > staleMs ? 'UNKNOWN' : row.status;
}

export function decideDelivery(
  existing: DeliveryRow | null,
  opts: { intent: SendIntent; resend: boolean; confirmUnknown: boolean; now: Date; staleMs?: number },
): Decision {
  if (!existing) return opts.intent === 'RETRY' ? { kind: 'NOT_FAILED', row: null } : { kind: 'SEND_NEW' };
  const status = effectiveStatus(existing, opts.now, opts.staleMs);
  switch (status) {
    case 'SENT':
      if (opts.intent === 'RETRY') return { kind: 'NOT_FAILED', row: existing };
      return opts.resend ? { kind: 'RESEND', row: existing } : { kind: 'ALREADY_SENT', row: existing };
    case 'SENDING':
      return { kind: 'IN_PROGRESS', row: existing };
    case 'UNKNOWN':
      return opts.confirmUnknown ? { kind: 'RETRY_UNKNOWN', row: existing } : { kind: 'UNKNOWN_BLOCKED', row: existing };
    case 'FAILED':
      if (existing.errorCode && PERMANENT_CODES.has(existing.errorCode)) {
        return {
          kind: 'NOT_RETRYABLE',
          row: existing,
          reason: 'The mail server refused this address. Correct the customer email on the order, then send again.',
        };
      }
      return { kind: 'RETRY', row: existing };
  }
}

/** error codes of a refusal that retrying the same address cannot fix */
const PERMANENT_CODES = new Set(['REJECTED', 'EENVELOPE', 'PERMANENT']);

// ------------------------------------------------------------------------------------------------ mail
export function buildInvoiceMail(input: {
  to: string;
  invoiceNumber: string;
  orderNumber: string | null;
  customerName: string | null;
  total: number | null;
  storeName: string | null;
  pdf: Buffer;
}): InvoiceMail {
  const store = (input.storeName ?? '').trim() || 'Our store';
  const subject = `Your invoice ${input.invoiceNumber}${input.orderNumber ? ` for order #${input.orderNumber}` : ''} - ${store}`.replace(/[\r\n]+/g, ' ').slice(0, 200);
  const hello = input.customerName?.trim() ? `Hi ${escapeHtml(input.customerName.trim())},` : 'Hello,';
  const total = typeof input.total === 'number' && Number.isFinite(input.total) ? `<p><strong>Order total: ৳${escapeHtml(input.total.toFixed(2))}</strong></p>` : '';
  const html =
    `<p>${hello}</p>` +
    `<p>Please find your invoice <strong>${escapeHtml(input.invoiceNumber)}</strong>${input.orderNumber ? ` for order #${escapeHtml(input.orderNumber)}` : ''} attached as a PDF.</p>` +
    total +
    `<p style="color:#666;font-size:13px;margin-top:24px;">${escapeHtml(store)}</p>`;
  const text =
    `${input.customerName?.trim() ? `Hi ${input.customerName.trim()},` : 'Hello,'}\n\n` +
    `Please find your invoice ${input.invoiceNumber}${input.orderNumber ? ` for order #${input.orderNumber}` : ''} attached as a PDF.\n` +
    (typeof input.total === 'number' && Number.isFinite(input.total) ? `Order total: ${input.total.toFixed(2)}\n` : '') +
    `\n${store}\n`;
  const safe = input.invoiceNumber.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'invoice';
  return { to: input.to, subject, html, text, attachments: [{ filename: `${safe}.pdf`, content: input.pdf, contentType: 'application/pdf' }] };
}

// ------------------------------------------------------------------------------------------------ selection
export interface SendSelection {
  ids: string[];
  mode: 'ids' | 'filter';
  matching: number;
  duplicatesIgnored: number;
}

export async function resolveSendSelection(req: SendRequest, deps: SendDeps): Promise<SendSelection> {
  if (!(EXPORT_SOURCES as readonly string[]).includes(req.source)) throw new ExportError(400, 'BAD_SOURCE', 'Unknown source');
  if (req.intent !== undefined && !(SEND_INTENTS as readonly string[]).includes(req.intent)) throw new ExportError(400, 'BAD_INTENT', 'Unknown intent');
  const hasIds = Array.isArray(req.ids) && req.ids.length > 0;
  const hasFilter = req.filter !== undefined && req.filter !== null;
  if (hasIds && hasFilter) throw new ExportError(400, 'BAD_SELECTION', 'Send either the selected ids or a filter, not both.');
  if (!hasIds && !hasFilter) throw new ExportError(400, 'NOTHING_SELECTED', 'Select at least one record, or send a filter.');
  if (hasIds) {
    const raw = req.ids as unknown[];
    const ids = uniqueOrderIds(raw);
    if (ids.length === 0) throw new ExportError(400, 'NOTHING_SELECTED', 'Select at least one record.');
    if (ids.length > SEND_MAX_RECORDS) {
      throw new ExportError(400, 'TOO_MANY', `You selected ${ids.length} records; one send holds at most ${SEND_MAX_RECORDS}. Select fewer, or send in batches.`);
    }
    return { ids, mode: 'ids', matching: ids.length, duplicatesIgnored: raw.length - ids.length };
  }
  const found = await deps.findIdsByFilter(req.source, req.filter as Record<string, unknown>, SEND_MAX_RECORDS);
  const ids = uniqueOrderIds(found.ids);
  if (ids.length !== found.ids.length) {
    throw new ExportError(500, 'SEND_INCONSISTENT', 'The filter resolved to repeated records; nothing was sent.');
  }
  if (ids.length === 0) throw new ExportError(400, 'NO_MATCH', 'No records match these filters.');
  return { ids, mode: 'filter', matching: ids.length, duplicatesIgnored: 0 };
}

// ------------------------------------------------------------------------------------------------ results
export interface SendResultRow {
  /** the id the caller sent / the list returned (order id for source ORDERS, invoice id for INVOICES) */
  id: string;
  orderId: string | null;
  orderNumber: string | null;
  invoiceId: string | null;
  invoiceNumber: string | null;
  outcome: SendOutcome;
  code: string | null;
  reason: string | null;
  /** masked */
  recipient: string | null;
  deliveryId: string | null;
  attempts: number;
  /** a later retry may succeed without anyone changing anything */
  retryable: boolean;
  issuedNow: boolean;
  sentAt: string | null;
}

export interface SendSummary {
  source: ExportSource;
  mode: 'ids' | 'filter';
  intent: SendIntent;
  batchId: string;
  requested: number;
  sent: number;
  alreadySent: number;
  failed: number;
  unknown: number;
  inProgress: number;
  skipped: number;
  notAttempted: number;
  issuedNow: number;
  duplicatesIgnored: number;
  /** the time budget ended the run before every record was reached: send the NOT_ATTEMPTED ones again (same batchId) */
  partial: boolean;
}

export interface SendRunResult {
  summary: SendSummary;
  results: SendResultRow[];
}

export interface SendCheck {
  source: ExportSource;
  mode: 'ids' | 'filter';
  requested: number;
  matching: number;
  duplicatesIgnored: number;
  /** records that would be attempted (valid recipient, eligible) */
  sendable: number;
  /** of those, no invoice yet: the send issues it first (needs invoices.manage) */
  willIssue: number;
  /** already sent to this address: skipped unless the caller resends */
  alreadySent: number;
  /** latest delivery FAILED: a retry is possible */
  failedBefore: number;
  /** latest delivery UNKNOWN: needs confirmation */
  unknownBefore: number;
  inProgress: number;
  problems: Array<{ id: string; orderNumber: string | null; invoiceNumber: string | null; code: SendProblemCode; reason: string }>;
  selectionChanged: boolean;
  channel: ChannelStatus;
  limits: { maxRecords: number };
}

const emptyRow = (id: string, c: SendCandidate | null): SendResultRow => ({
  id,
  orderId: c?.orderId ?? null,
  orderNumber: c?.orderNumber ?? null,
  invoiceId: c?.invoiceId ?? null,
  invoiceNumber: c?.invoiceNumber ?? null,
  outcome: 'SKIPPED',
  code: null,
  reason: null,
  recipient: null,
  deliveryId: null,
  attempts: 0,
  retryable: false,
  issuedNow: false,
  sentAt: null,
});

function rowFromDelivery(base: SendResultRow, d: DeliveryRow): SendResultRow {
  return { ...base, invoiceId: d.invoiceId, invoiceNumber: d.invoiceNumber, recipient: maskEmail(d.recipient), deliveryId: d.id, attempts: d.attempts, sentAt: d.sentAt ? d.sentAt.toISOString() : null };
}

// ------------------------------------------------------------------------------------------------ check (dry run)
export async function checkSend(req: SendRequest, ctx: SendContext, deps: SendDeps): Promise<SendCheck> {
  await authorize(req, deps);
  const sel = await resolveSendSelection(req, deps);
  const canIssue = req.source === 'ORDERS' ? await deps.hasPermission('invoices.manage') : false;
  const found = await deps.loadCandidates(req.source, sel.ids);
  const cls = classifyCandidates(sel.ids, found, { canIssue, mayIssue: true });
  const byId = new Map(found.map((c) => [c.id, c]));
  const problems: SendCheck['problems'] = cls.problems.map((p) => ({ id: p.id, orderNumber: p.orderNumber, invoiceNumber: p.invoiceNumber, code: p.code, reason: p.reason }));
  let sendable = 0;
  let alreadySent = 0;
  let failedBefore = 0;
  let unknownBefore = 0;
  let inProgress = 0;
  const now = deps.now();
  const intent: SendIntent = req.intent ?? 'SEND';
  for (const c of [...cls.ready, ...cls.willIssue]) {
    const rc = validateRecipient(byId.get(c.id)?.customerEmail);
    if (!rc.ok) {
      problems.push({ id: c.id, orderNumber: c.orderNumber, invoiceNumber: c.invoiceNumber, code: rc.code, reason: rc.reason });
      continue;
    }
    const existing = c.invoiceId ? await deps.store.findLatestFor(c.invoiceId, rc.lower) : null;
    const sent = existing ? effectiveStatus(existing, now) : null;
    if (intent === 'RETRY' && sent !== 'FAILED' && !(sent === 'UNKNOWN' && req.confirmUnknown)) {
      problems.push({ id: c.id, orderNumber: c.orderNumber, invoiceNumber: c.invoiceNumber, code: 'NOT_FAILED', reason: 'Its latest delivery did not fail, so there is nothing to retry' });
      continue;
    }
    if (sent === 'SENT') alreadySent++;
    else if (sent === 'FAILED') failedBefore++;
    else if (sent === 'UNKNOWN') unknownBefore++;
    else if (sent === 'SENDING') inProgress++;
    sendable++;
  }
  const willIssue = intent === 'RETRY' ? 0 : cls.willIssue.filter((c) => validateRecipient(byId.get(c.id)?.customerEmail).ok).length;
  return {
    source: req.source,
    mode: sel.mode,
    requested: sel.ids.length,
    matching: sel.matching,
    duplicatesIgnored: sel.duplicatesIgnored,
    sendable,
    willIssue,
    alreadySent,
    failedBefore,
    unknownBefore,
    inProgress,
    problems,
    selectionChanged: sel.mode === 'filter' && req.expectedTotal !== undefined && req.expectedTotal !== sel.matching,
    channel: deps.channelStatus(),
    limits: { maxRecords: SEND_MAX_RECORDS },
  };
}

// ------------------------------------------------------------------------------------------------ run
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

/** Identity of "this user asked to send this selection in this form" (requestId is NOT part of it, so a second click is caught). */
export function sendFingerprint(actorId: string | null, req: SendRequest): string {
  const ids = Array.isArray(req.ids) ? [...new Set(req.ids.map(String))].sort() : undefined;
  return createHash('sha256')
    .update(JSON.stringify(stable({ a: actorId, s: req.source, ids, f: req.filter, i: req.intent ?? 'SEND', r: !!req.resend, u: !!req.confirmUnknown, op: 'invoice-send' })))
    .digest('hex');
}

/** Every error text that is stored, returned or exported passes through here first (see invoice-send.redact.ts). */
const safeMessage = (m: unknown): string => redactErrorText(m);

export async function runSend(req: SendRequest, ctx: SendContext, deps: SendDeps): Promise<SendRunResult> {
  await authorize(req, deps);
  if (typeof req.requestId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(req.requestId)) {
    throw new ExportError(400, 'BAD_REQUEST_ID', 'A requestId of 8-64 letters, digits, - or _ is required (one per click).');
  }
  const intent: SendIntent = req.intent ?? 'SEND';
  const release = ctx.guard.acquire(sendFingerprint(ctx.actorId, req));
  try {
    const sel = await resolveSendSelection(req, deps);
    if (sel.mode === 'filter' && req.expectedTotal !== undefined && req.expectedTotal !== sel.matching) {
      throw new ExportError(409, 'SELECTION_CHANGED', `The number of matching records changed from ${req.expectedTotal} to ${sel.matching} since you looked. Review the selection and confirm again.`, {
        expected: req.expectedTotal,
        actual: sel.matching,
      });
    }

    // Delivery configuration FIRST: nothing is written, issued or attempted when the channel cannot send.
    const channel = deps.channelStatus();
    if (!channel.configured) {
      throw new ExportError(409, 'DELIVERY_NOT_CONFIGURED', `Email delivery is not configured on the server, so nothing was sent.${channel.problems.length ? ` ${channel.problems.join('; ')}.` : ''}`, { problems: channel.problems });
    }
    const health = await deps.verifyChannel();
    if (!health.ok) {
      throw new ExportError(503, 'DELIVERY_UNAVAILABLE', `The email server could not be reached or refused our login (${health.code ?? 'unknown error'}), so nothing was sent. Check the SMTP settings and try again.`, { code: health.code ?? null });
    }

    const canIssue = req.source === 'ORDERS' ? await deps.hasPermission('invoices.manage') : false;
    const found = await deps.loadCandidates(req.source, sel.ids);
    const cls = classifyCandidates(sel.ids, found, { canIssue, mayIssue: true });
    const byId = new Map(found.map((c) => [c.id, c]));
    const problemById = new Map(cls.problems.map((p) => [p.id, p]));
    const willIssue = new Set(cls.willIssue.map((c) => c.id));

    const batchId = req.batchId && /^[A-Za-z0-9_-]{8,64}$/.test(req.batchId) ? req.batchId : deps.uuid();
    const budget = ctx.timeBudgetMs ?? SEND_DEFAULT_TIME_BUDGET_MS;
    const clock = deps.clock ?? (() => Date.now());
    const startedAt = clock();
    const storeName = await deps.storeName();
    const results: SendResultRow[] = [];

    for (const id of sel.ids) {
      const cand = byId.get(id) ?? null;
      const row = emptyRow(id, cand);

      const classified = problemById.get(id);
      if (classified) {
        results.push({ ...row, outcome: 'SKIPPED', code: classified.code, reason: classified.reason });
        continue;
      }
      if (clock() - startedAt > budget) {
        results.push({ ...row, outcome: 'NOT_ATTEMPTED', code: 'TIME_BUDGET', reason: 'The time limit of this request was reached before this record. Send it again to continue.', retryable: true });
        continue;
      }
      const c = cand as SendCandidate;
      const rc = validateRecipient(c.customerEmail);
      if (!rc.ok) {
        results.push({ ...row, outcome: 'SKIPPED', code: rc.code, reason: rc.reason });
        continue;
      }
      results.push(await deliverOne(c, rc, willIssue.has(id), row, { req, intent, ctx, deps, batchId, storeName }));
    }

    // invariants: nothing lost, nothing repeated
    const ids = new Set(results.map((r) => r.id));
    if (results.length !== sel.ids.length || ids.size !== results.length || sel.ids.some((i) => !ids.has(i))) {
      throw new ExportError(500, 'SEND_INCONSISTENT', 'The send did not add up (a record was lost or repeated).');
    }

    const count = (o: SendOutcome) => results.filter((r) => r.outcome === o).length;
    const summary: SendSummary = {
      source: req.source,
      mode: sel.mode,
      intent,
      batchId,
      requested: sel.ids.length,
      sent: count('SENT'),
      alreadySent: count('ALREADY_SENT'),
      failed: count('FAILED'),
      unknown: count('UNKNOWN'),
      inProgress: count('IN_PROGRESS'),
      skipped: count('SKIPPED'),
      notAttempted: count('NOT_ATTEMPTED'),
      issuedNow: results.filter((r) => r.issuedNow).length,
      duplicatesIgnored: sel.duplicatesIgnored,
      partial: count('NOT_ATTEMPTED') > 0,
    };
    await safeAudit(deps, {
      actorId: ctx.actorId,
      action: 'invoice.bulk_send',
      module: 'invoices',
      entityId: null,
      after: {
        ...summary,
        requestId: req.requestId,
        resend: !!req.resend,
        // counts and filter KEYS only: a search text can be a customer's phone number; never an email address
        filterKeys: sel.mode === 'filter' ? Object.keys(req.filter ?? {}) : undefined,
        problemCodes: [...new Set(results.filter((r) => r.code && r.outcome !== 'SENT' && r.outcome !== 'ALREADY_SENT').map((r) => r.code))],
      },
    });
    ctx.guard.markDone(ctx.actorId, req.requestId);
    return { summary, results };
  } finally {
    release();
  }
}

async function safeAudit(deps: SendDeps, entry: Record<string, unknown>) {
  try {
    await deps.audit(entry);
  } catch (err) {
    // best effort, like every other invoice audit: a missing audit row must not turn a real send into an error
    deps.log?.('error', `invoice send audit write failed: ${err instanceof Error ? err.name : 'error'}`);
  }
}

interface Ctx {
  req: SendRequest;
  intent: SendIntent;
  ctx: SendContext;
  deps: SendDeps;
  batchId: string;
  storeName: string | null;
}

/** One record, from "maybe issue the invoice" to a terminal result. Never throws for a record-level problem. */
async function deliverOne(c: SendCandidate, rc: Extract<RecipientCheck, { ok: true }>, needsIssue: boolean, base: SendResultRow, k: Ctx): Promise<SendResultRow> {
  const { deps, req, intent, ctx } = k;
  let invoiceId = c.invoiceId;
  let invoiceNumber = c.invoiceNumber;
  let issuedNow = false;
  const masked = maskEmail(rc.email);
  const out = (patch: Partial<SendResultRow>): SendResultRow => ({ ...base, invoiceId, invoiceNumber, recipient: masked, issuedNow, ...patch });

  try {
    // 1) issue the missing invoice (idempotent: a concurrent request that issued it first is reused, never duplicated)
    if (needsIssue && !invoiceId) {
      // a RETRY only touches records that already have a failed delivery; it never issues an invoice
      if (intent === 'RETRY') return out({ outcome: 'SKIPPED', code: 'NOT_FAILED', reason: 'Its latest delivery did not fail, so there is nothing to retry' });
      try {
        const r = await deps.issueInvoice(c.orderId);
        invoiceId = r.invoiceId;
        invoiceNumber = r.invoiceNumber;
        issuedNow = r.created;
      } catch (err) {
        return out({ outcome: 'SKIPPED', code: 'ISSUE_FAILED', reason: safeMessage((err as Error)?.message) || 'Could not issue the invoice, please retry', retryable: true });
      }
    }
    if (!invoiceId || !invoiceNumber) return out({ outcome: 'SKIPPED', code: 'RECORD_MISSING', reason: 'The invoice record could not be found' });

    // 2) duplicate protection: what does the database already know about this invoice + address?
    const now = deps.now();
    const key = sendKey(invoiceId, rc.lower);
    const existing = intent === 'RETRY' ? await deps.store.findLatestFor(invoiceId, rc.lower) : await deps.store.findByDedupeKey(key);
    const decision = decideDelivery(existing, { intent, resend: !!req.resend, confirmUnknown: !!req.confirmUnknown, now });

    let delivery: DeliveryRow | null = null;
    switch (decision.kind) {
      case 'ALREADY_SENT':
        return out({ ...fromRow(decision.row), outcome: 'ALREADY_SENT', code: 'ALREADY_SENT', reason: `Already sent${decision.row.sentAt ? ` on ${decision.row.sentAt.toISOString().slice(0, 10)}` : ''}. Use "Send again" to send another copy.` });
      case 'IN_PROGRESS':
        return out({ ...fromRow(decision.row), outcome: 'IN_PROGRESS', code: 'IN_PROGRESS', reason: 'Another send of this invoice is running right now', retryable: true });
      case 'UNKNOWN_BLOCKED':
        return out({ ...fromRow(decision.row), outcome: 'UNKNOWN', code: 'UNKNOWN_OUTCOME', reason: 'An earlier attempt may already have reached the customer. Confirm to send it again.' });
      case 'NOT_FAILED':
        return out({ ...(decision.row ? fromRow(decision.row) : {}), outcome: 'SKIPPED', code: 'NOT_FAILED', reason: 'Its latest delivery did not fail, so there is nothing to retry' });
      case 'NOT_RETRYABLE':
        return out({ ...fromRow(decision.row), outcome: 'FAILED', code: decision.row.errorCode ?? 'REJECTED', reason: decision.reason, retryable: false });
      case 'SEND_NEW': {
        const ins = await deps.store.insert(newRow(invoiceId, invoiceNumber, c, rc.email, key, k));
        if (!ins.created) {
          // a concurrent request created the row between our read and our insert: it owns this send
          return out({ ...fromRow(ins.row), ...describeExisting(ins.row, now) });
        }
        delivery = ins.row;
        break;
      }
      case 'RESEND': {
        const ins = await deps.store.insert(newRow(invoiceId, invoiceNumber, c, rc.email, resendKey(invoiceId, rc.lower, req.requestId), k));
        if (!ins.created) {
          // the same resend request already ran (a retried HTTP call): never a second copy
          return out({ ...fromRow(ins.row), ...describeExisting(ins.row, now) });
        }
        delivery = ins.row;
        break;
      }
      case 'RETRY':
      case 'RETRY_UNKNOWN': {
        const claimed = await deps.store.claim(decision.row, {
          status: 'SENDING',
          attempts: decision.row.attempts + 1,
          lastAttemptAt: now,
          errorCode: null,
          errorMessage: null,
          requestedById: ctx.actorId,
          requestId: req.requestId,
          batchId: k.batchId,
        });
        if (!claimed) return out({ ...fromRow(decision.row), outcome: 'IN_PROGRESS', code: 'IN_PROGRESS', reason: 'Another send of this invoice is running right now', retryable: true });
        delivery = claimed;
        break;
      }
    }
    const d = delivery as DeliveryRow;

    // 3) render + send. From here on the row is SENDING and MUST end in a terminal status.
    let record: any;
    let pdf: Buffer;
    try {
      record = await deps.loadRecord(invoiceId);
      if (!record) throw new Error('The invoice record could not be loaded');
      pdf = await deps.renderPdf(record);
    } catch (err) {
      const fin = await finish(deps, d, { status: 'FAILED', errorCode: 'RENDER_FAILED', errorMessage: safeMessage(`Could not prepare the invoice PDF: ${(err as Error)?.message ?? 'error'}`) });
      await auditAttempt(deps, ctx, k, d, 'FAILED', 'RENDER_FAILED');
      return out({ ...fromRow(fin.row), outcome: 'FAILED', code: 'RENDER_FAILED', reason: safeMessage(`Could not prepare the invoice PDF: ${(err as Error)?.message ?? 'error'}`), retryable: true });
    }

    let mail: MailResult;
    try {
      mail = await deps.sendMail(
        buildInvoiceMail({ to: rc.email, invoiceNumber, orderNumber: c.orderNumber, customerName: c.customerName, total: c.total, storeName: k.storeName, pdf }),
      );
    } catch (err) {
      // the adapter must not throw; if it does, whether the server took the message is unknown
      mail = { outcome: 'UNKNOWN', code: 'ADAPTER_ERROR', message: safeMessage((err as Error)?.message) };
    }

    if (mail.outcome === 'ACCEPTED') {
      const fin = await finish(deps, d, { status: 'SENT', sentAt: deps.now(), providerId: mail.provider ?? null, providerMessageId: mail.messageId ?? null, errorCode: null, errorMessage: null });
      await auditAttempt(deps, ctx, k, d, 'SENT', null);
      return out({ ...fromRow(fin.row), outcome: 'SENT', code: null, reason: fin.ok ? null : 'Sent, but the delivery record could not be updated; check the delivery history', sentAt: fin.row.sentAt ? fin.row.sentAt.toISOString() : deps.now().toISOString() });
    }
    if (mail.outcome === 'UNKNOWN') {
      const fin = await finish(deps, d, { status: 'UNKNOWN', providerId: mail.provider ?? null, errorCode: mail.code ?? 'UNKNOWN', errorMessage: safeMessage(mail.message) });
      await auditAttempt(deps, ctx, k, d, 'UNKNOWN', sanitizeErrorCode(mail.code) ?? 'UNKNOWN');
      return out({ ...fromRow(fin.row), outcome: 'UNKNOWN', code: sanitizeErrorCode(mail.code) ?? 'UNKNOWN', reason: 'The mail server did not confirm. The invoice may or may not have reached the customer; confirm to send it again.', retryable: false });
    }
    // TEMPORARY / AUTH / PERMANENT: provably not accepted
    const permanent = mail.outcome === 'PERMANENT';
    const code = permanent ? 'REJECTED' : (sanitizeErrorCode(mail.code) ?? mail.outcome);
    const reason = safeMessage(mail.message) || (permanent ? 'The mail server refused this address' : 'The mail server did not accept the message');
    const fin = await finish(deps, d, { status: 'FAILED', providerId: mail.provider ?? null, errorCode: code, errorMessage: reason });
    await auditAttempt(deps, ctx, k, d, 'FAILED', code);
    return out({ ...fromRow(fin.row), outcome: 'FAILED', code, reason, retryable: !permanent });
  } catch (err) {
    // anything unexpected for ONE record is reported on that record; the other records still run
    deps.log?.('error', `invoice send failed for ${c.id}: ${err instanceof Error ? err.name : 'error'}`);
    return out({ outcome: 'FAILED', code: 'INTERNAL', reason: 'Unexpected error; check the delivery history before retrying', retryable: false });
  }

  function fromRow(d: DeliveryRow): Partial<SendResultRow> {
    return { deliveryId: d.id, attempts: d.attempts, sentAt: d.sentAt ? d.sentAt.toISOString() : null, invoiceId: d.invoiceId, invoiceNumber: d.invoiceNumber };
  }
}

/** The result of a record whose row was created by someone else a moment ago (a concurrent request, or the same request retried). */
function describeExisting(row: DeliveryRow, now: Date): Partial<SendResultRow> {
  switch (effectiveStatus(row, now)) {
    case 'SENT':
      return { outcome: 'ALREADY_SENT', code: 'ALREADY_SENT', reason: 'Already sent' };
    case 'SENDING':
      return { outcome: 'IN_PROGRESS', code: 'IN_PROGRESS', reason: 'Another send of this invoice is running right now', retryable: true };
    case 'UNKNOWN':
      return { outcome: 'UNKNOWN', code: 'UNKNOWN_OUTCOME', reason: 'An earlier attempt may already have reached the customer. Confirm to send it again.' };
    default:
      return { outcome: 'FAILED', code: sanitizeErrorCode(row.errorCode) ?? 'FAILED', reason: row.errorMessage ? redactErrorText(row.errorMessage) : 'The earlier attempt failed', retryable: !(row.errorCode && PERMANENT_CODES.has(row.errorCode)) };
  }
}

function newRow(invoiceId: string, invoiceNumber: string, c: SendCandidate, email: string, dedupeKey: string, k: Ctx): NewDelivery {
  return {
    batchId: k.batchId,
    invoiceId,
    orderId: c.orderId,
    invoiceNumber,
    orderNumber: c.orderNumber ?? '',
    recipient: email,
    dedupeKey,
    requestedById: k.ctx.actorId,
    requestId: k.req.requestId,
    status: 'SENDING',
    attempts: 1,
    lastAttemptAt: k.deps.now(),
  };
}

async function finish(deps: SendDeps, d: DeliveryRow, rawPatch: DeliveryPatch): Promise<{ row: DeliveryRow; ok: boolean }> {
  // 12CF-Final: redaction happens HERE, before the database write, so a recipient address / credential echoed by the mail server
  // is never persisted (and everything that reads the row later is already clean).
  const patch: DeliveryPatch = { ...rawPatch };
  if ('errorMessage' in patch) patch.errorMessage = patch.errorMessage ? redactErrorText(patch.errorMessage) : null;
  if ('errorCode' in patch) patch.errorCode = sanitizeErrorCode(patch.errorCode);
  try {
    return { row: await deps.store.finish(d.id, patch), ok: true };
  } catch (err) {
    deps.log?.('error', `invoice delivery ${d.id} could not be updated to ${patch.status}: ${err instanceof Error ? err.name : 'error'}`);
    return { row: { ...d, ...patch } as DeliveryRow, ok: false };
  }
}

async function auditAttempt(deps: SendDeps, ctx: SendContext, k: Ctx, d: DeliveryRow, status: DeliveryStatus, code: string | null) {
  await safeAudit(deps, {
    actorId: ctx.actorId,
    action: 'invoice.send',
    module: 'invoices',
    entityId: d.invoiceId,
    // no address, no PDF, no customer name: who / which invoice / what happened
    after: { invoiceNumber: d.invoiceNumber, orderId: d.orderId, orderNumber: d.orderNumber, status, code, attempt: d.attempts, deliveryId: d.id, batchId: k.batchId, channel: 'EMAIL' },
  });
}

// ------------------------------------------------------------------------------------------------ reports
const CSV_FORMULA = /^[=+\-@\t\r]/;

/** RFC 4180 cell; a leading = + - @ is neutralised so a spreadsheet never runs a customer-controlled value as a formula. */
export function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? '' : String(v);
  if (CSV_FORMULA.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const RESULT_CSV_HEADER = ['Reference', 'Order number', 'Invoice number', 'Result', 'Code', 'Reason', 'Recipient (masked)', 'Attempts', 'Invoice issued by this run', 'Delivery ID', 'Sent at'];

export function buildResultsCsv(results: SendResultRow[]): string {
  const lines = [RESULT_CSV_HEADER.map(csvCell).join(',')];
  for (const r of results) {
    lines.push(
      [r.orderNumber ?? r.invoiceNumber ?? r.id, r.orderNumber, r.invoiceNumber, r.outcome, sanitizeErrorCode(r.code), r.reason ? redactErrorText(r.reason) : r.reason, r.recipient, r.attempts, r.issuedNow ? 'yes' : 'no', r.deliveryId, r.sentAt].map(csvCell).join(','),
    );
  }
  return lines.join('\r\n') + '\r\n';
}

/** The persisted history of one batch (survives a reload; rows that were skipped before any attempt are not in it). */
export function buildDeliveryReportCsv(rows: DeliveryRow[]): string {
  const header = ['Order number', 'Invoice number', 'Status', 'Code', 'Error', 'Recipient (masked)', 'Attempts', 'Requested by', 'Batch', 'Last attempt', 'Sent at', 'Delivery ID'];
  const lines = [header.map(csvCell).join(',')];
  for (const d of rows) {
    lines.push(
      [d.orderNumber, d.invoiceNumber, d.status, sanitizeErrorCode(d.errorCode), d.errorMessage ? redactErrorText(d.errorMessage) : d.errorMessage, maskEmail(d.recipient), d.attempts, d.requestedById, d.batchId, d.lastAttemptAt?.toISOString(), d.sentAt?.toISOString(), d.id].map(csvCell).join(','),
    );
  }
  return lines.join('\r\n') + '\r\n';
}

/** What a list needs to show next to an invoice: the newest delivery per invoice, address masked. */
export function latestPerInvoice(rows: DeliveryRow[], now: Date): Record<string, { deliveryId: string; status: DeliveryStatus; recipient: string | null; attempts: number; errorCode: string | null; errorMessage: string | null; sentAt: string | null; updatedAt: string }> {
  const out: Record<string, any> = {};
  const sorted = [...rows].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  for (const d of sorted) {
    out[d.invoiceId] = {
      deliveryId: d.id,
      status: effectiveStatus(d, now),
      recipient: maskEmail(d.recipient),
      attempts: d.attempts,
      errorCode: sanitizeErrorCode(d.errorCode),
      // rows written before 12CF-Final may still hold an address: cleaned again on the way out
      errorMessage: d.errorMessage ? redactErrorText(d.errorMessage) : null,
      sentAt: d.sentAt ? d.sentAt.toISOString() : null,
      updatedAt: d.updatedAt.toISOString(),
    };
  }
  return out;
}
