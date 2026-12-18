// PHASE 11EF - CSV BULK ORDER MANAGEMENT: pure rules (no Nest, no Prisma, no imports), so they run under plain Node and are
// unit-testable without a database.
//
// FILE SHAPE: one CSV row per product item. Rows are GROUPED INTO ORDERS by order identity (platform + platform order id,
// or platform + internal order number). Order-level cells (customer, money, status ...) are repeated on each row of an
// order and must agree; a blank repeat is fine. Every problem is reported as { row, field, message }: the CSV row, the
// column and a plain reason. Nothing here guesses, trims silently past a limit, or drops data.
//
// Three tiny helpers below (platform key, order id, SKU key, cents) deliberately mirror the existing 11EE / 09 helpers
// (order-platform.util.ts, order-import-sku.util.ts, order-import-financial.util.ts); the unit test proves they agree.

export const BULK_MAX_ORDERS = 500;
export const BULK_MAX_ROWS = 5000;
export const BULK_MAX_BYTES = 5 * 1024 * 1024;
export const BULK_MAX_LINES_PER_ORDER = 50;
export const BULK_MAX_RECORDS = 20000; // physical records read (data + blank lines), bounds memory on a file of empty lines
export const BULK_MAX_COLUMNS = 40;
export const BULK_MAX_FIELD_BYTES = 8 * 1024;
export const BULK_MAX_QUANTITY = 100_000;
export const BULK_MAX_CENTS = 999_999_999_999; // DECIMAL(12,2)
export const CLEAR_TOKEN = '[clear]';

export const BULK_OPERATIONS = ['CREATE', 'UPDATE', 'DELETE'] as const;
export type BulkOperation = (typeof BULK_OPERATIONS)[number];

export const ORDER_STATUS_NAMES = [
  'PENDING', 'CONFIRMED', 'PROCESSING', 'READY_TO_SHIP', 'SHIPPED', 'COMPLETED', 'CANCELLED', 'RETURNED', 'REFUNDED',
  'FAILED_DELIVERY',
] as const;
export const PAYMENT_STATUS_NAMES = ['UNPAID', 'PAID', 'PARTIALLY_PAID', 'REFUNDED', 'FAILED'] as const;
export type OrderStatusName = (typeof ORDER_STATUS_NAMES)[number];
export type PaymentStatusName = (typeof PAYMENT_STATUS_NAMES)[number];

export const BIKUBUY_KEY = 'bikubuy';

/** Template column order. `import_error` / `error_*` columns are tolerated on upload (they come from the failed-rows file) and ignored. */
export const TEMPLATE_COLUMNS = [
  'operation', 'platform', 'platform_order_id', 'order_number',
  'customer_name', 'customer_phone', 'customer_email', 'shipping_address',
  'sku', 'variation', 'quantity', 'unit_price',
  'discount', 'delivery_charge', 'platform_fee', 'order_total',
  'payment_method', 'payment_status', 'status', 'delete_reason',
] as const;
export type BulkColumn = (typeof TEMPLATE_COLUMNS)[number];

export const REQUIRED_HEADER_COLUMNS: readonly BulkColumn[] = ['operation', 'platform'];
export const IGNORED_COLUMNS = ['import_error', 'error_field', 'error_reason', 'error_row'] as const;

/** Cells that hold customer data: never echoed into a downloadable error report. */
export const PII_COLUMNS: readonly string[] = ['customer_name', 'customer_phone', 'customer_email', 'shipping_address'];

export interface BulkError {
  row: number;
  field: string;
  message: string;
}

export class BulkFileError extends Error {}

// ---------------------------------------------------------------------------------------------------------------------
// Small shared helpers (mirrors of the existing ones, see header)
// ---------------------------------------------------------------------------------------------------------------------
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const CONTROL_EXCEPT_LINEBREAK = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

export function cleanPlatformName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const text = raw.replace(/\t/g, ' ');
  if (CONTROL_CHARS.test(text)) return '';
  return text.replace(/\s+/g, ' ').trim().slice(0, 60);
}
export function normalizePlatformKey(raw: unknown): string {
  const name = cleanPlatformName(raw);
  if (!name) return '';
  return name.toLowerCase().replace(/[\s_]+/g, '-').replace(/-+/g, '-');
}
export const skuKey = (raw: unknown): string => (raw === undefined || raw === null ? '' : String(raw).trim().toLowerCase());

/** Exact integer cents of a plain amount like "1250" or "1250.5" / "1250.50". null for anything else. */
export function parseMoneyCents(raw: string): number | null {
  const m = /^(\d{1,10})(?:\.(\d{1,2}))?$/.exec(raw.trim());
  if (!m) return null;
  const cents = Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0') || '0');
  return cents <= BULK_MAX_CENTS ? cents : null;
}
export const centsToMoney = (c: number): number => c / 100;
export const formatCents = (c: number): string => (c / 100).toFixed(2);

const SOURCE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{1,58}[A-Za-z0-9]$/;
const PHONE_RE = /^\+?[0-9][0-9 -]{5,18}[0-9]$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ---------------------------------------------------------------------------------------------------------------------
// CSV text <-> records (RFC 4180: quotes, doubled quotes, CRLF / LF / CR, line breaks inside quotes)
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Splits CSV text into records (arrays of cells). Blank lines are KEPT as records (`['']`) so the caller can number rows
 * the way a spreadsheet does. A stray quote or an unterminated quote is an error naming the row (never the content).
 */
export function parseCsvRecords(text: string, maxRecords = BULK_MAX_RECORDS): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let inQuotes = false;
  let quoteRow = 0;
  let afterQuote = false; // just closed a quoted cell: only , / newline / EOF may follow
  let fieldStarted = false;
  const endField = () => {
    record.push(field);
    field = '';
    fieldStarted = false;
    afterQuote = false;
  };
  const endRecord = () => {
    endField();
    records.push(record);
    record = [];
    if (records.length > maxRecords) throw new BulkFileError(`The file has more than ${maxRecords} rows or blank lines`);
  };
  const n = text.length;
  for (let i = 0; i < n; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
          afterQuote = true;
        }
      } else field += ch;
      continue;
    }
    if (ch === '"') {
      if (fieldStarted || afterQuote) {
        throw new BulkFileError(`Row ${records.length + 1} has a stray quote. Put the whole cell in quotes and double any quote inside it`);
      }
      inQuotes = true;
      fieldStarted = true;
      quoteRow = records.length + 1;
      continue;
    }
    if (ch === ',') {
      endField();
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      endRecord();
      continue;
    }
    if (afterQuote) {
      throw new BulkFileError(`Row ${records.length + 1} has text after a closing quote. Check quotes and commas`);
    }
    field += ch;
    fieldStarted = true;
  }
  if (inQuotes) throw new BulkFileError(`A quoted cell that starts on row ${quoteRow} is never closed`);
  // last record without a trailing line break
  if (fieldStarted || afterQuote || field !== '' || record.length > 0) endRecord();
  return records;
}

export interface BulkRowInput {
  /** 1-based position in the file as a spreadsheet shows it (header = row 1, blank lines counted). */
  rowNumber: number;
  cells: Record<string, string>;
}

export interface ParsedBulkFile {
  headers: string[];
  rows: BulkRowInput[];
  unknownColumns: string[];
}

export function normalizeHeader(h: string): string {
  return h.trim().toLowerCase().replace(/[\s-]+/g, '_');
}

/** Text -> rows with original row numbers. Every failure is a safe, user-readable BulkFileError. */
export function parseBulkCsvText(input: string): ParsedBulkFile {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const records = parseCsvRecords(text);
  const isBlank = (c: string[]) => c.length <= 1 && (c[0] ?? '').trim() === '';
  const headerIdx = records.findIndex((c) => !isBlank(c));
  if (headerIdx < 0) throw new BulkFileError('The file needs a header row and at least one data row');
  const headers = records[headerIdx].map(normalizeHeader);
  if (headers.length > BULK_MAX_COLUMNS) throw new BulkFileError(`Too many columns (max ${BULK_MAX_COLUMNS})`);
  if (headers.some((h) => !h)) throw new BulkFileError('The header row contains an empty column name');
  const dup = headers.find((h, i) => headers.indexOf(h) !== i);
  if (dup) throw new BulkFileError(`Duplicate column "${dup.slice(0, 40)}"`);
  const missing = REQUIRED_HEADER_COLUMNS.filter((c) => !headers.includes(c));
  if (missing.length) {
    throw new BulkFileError(`Missing required column(s): ${missing.join(', ')}. Download the template for the expected header`);
  }
  const dataIdx: number[] = [];
  for (let i = headerIdx + 1; i < records.length; i++) if (!isBlank(records[i])) dataIdx.push(i);
  if (dataIdx.length === 0) throw new BulkFileError('The file needs a header row and at least one data row');
  if (dataIdx.length > BULK_MAX_ROWS) {
    throw new BulkFileError(`This file has ${dataIdx.length} rows; the limit is ${BULK_MAX_ROWS} rows per file. Split it into smaller files`);
  }
  const rows: BulkRowInput[] = dataIdx.map((idx) => {
    const cells = records[idx];
    const rowNumber = idx + 1;
    if (cells.length !== headers.length) {
      throw new BulkFileError(
        `Row ${rowNumber} has ${cells.length} column(s) but the header has ${headers.length}. Check quotes and commas; nothing was read`,
      );
    }
    const o: Record<string, string> = {};
    headers.forEach((h, i) => {
      const v = cells[i] ?? '';
      if (Buffer.byteLength(v, 'utf8') > BULK_MAX_FIELD_BYTES) {
        throw new BulkFileError(`Row ${rowNumber}, column "${h.slice(0, 40)}" is larger than ${BULK_MAX_FIELD_BYTES} bytes`);
      }
      o[h] = v;
    });
    return { rowNumber, cells: o };
  });
  const known = new Set<string>([...TEMPLATE_COLUMNS, ...IGNORED_COLUMNS]);
  return { headers, rows, unknownColumns: headers.filter((h) => !known.has(h)) };
}

// ---------------------------------------------------------------------------------------------------------------------
// Row parsing
// ---------------------------------------------------------------------------------------------------------------------
/** blank -> undefined (keep / not given), [clear] -> null, else the trimmed text. */
export type Cell = string | null | undefined;
export function readCell(raw: unknown): Cell {
  if (raw === undefined || raw === null) return undefined;
  const s = String(raw).trim();
  if (s === '') return undefined;
  return s.toLowerCase() === CLEAR_TOKEN ? null : s;
}

interface ParsedRow {
  rowNumber: number;
  operation: BulkOperation | null;
  platformName: string;
  platformKey: string;
  platformOrderId: string | null;
  orderNumber: string | null;
  customerName: Cell;
  customerPhone: Cell;
  customerEmail: Cell;
  shippingAddress: Cell;
  sku: string | null;
  variation: string | null;
  quantity: number | null;
  unitPriceCents: number | null;
  discountCents: number | null;
  deliveryCents: number | null;
  platformFeeCents: number | null;
  totalCents: number | null;
  paymentMethod: Cell;
  paymentStatus: PaymentStatusName | null;
  status: OrderStatusName | null;
  deleteReason: Cell;
  present: Set<string>;
}

function parseRow(input: BulkRowInput, errors: BulkError[]): ParsedRow {
  const row = input.rowNumber;
  const err = (field: string, message: string) => errors.push({ row, field, message });
  const raw = (k: string): string => (input.cells[k] ?? '').trim();
  const present = new Set<string>();
  for (const c of TEMPLATE_COLUMNS) if (raw(c) !== '') present.add(c);

  const single = (field: string, max: number, label = field): string | null => {
    const v = raw(field);
    if (v === '') return null;
    if (CONTROL_CHARS.test(v)) {
      err(field, `${label} must not contain line breaks or control characters`);
      return null;
    }
    if (v.length > max) {
      err(field, `${label} is longer than ${max} characters`);
      return null;
    }
    return v;
  };
  const money = (field: string, label: string): number | null => {
    const v = raw(field);
    if (v === '') return null;
    const c = parseMoneyCents(v);
    if (c === null) err(field, `${label} must be a plain amount like 1250 or 1250.50 (no currency symbol, no comma; max 2 decimals)`);
    return c;
  };

  // operation
  let operation: BulkOperation | null = null;
  const opRaw = raw('operation').toUpperCase();
  if (opRaw === '') err('operation', 'operation is required: CREATE, UPDATE or DELETE');
  else if ((BULK_OPERATIONS as readonly string[]).includes(opRaw)) operation = opRaw as BulkOperation;
  else err('operation', 'operation must be CREATE, UPDATE or DELETE');

  // platform
  const platformRaw = raw('platform');
  const platformName = cleanPlatformName(platformRaw);
  if (platformRaw === '') err('platform', 'platform is required (for example Daraz, Facebook Shop or the Bikubuy website channel value)');
  else if (!platformName || !SOURCE_NAME_RE.test(platformName)) {
    err('platform', 'platform must be 3-60 characters: letters, numbers, space, . _ -');
  }
  const platformKey = platformName && SOURCE_NAME_RE.test(platformName) ? normalizePlatformKey(platformName) : '';

  const pid = raw('platform_order_id');
  let platformOrderId: string | null = null;
  if (pid !== '') {
    if (CONTROL_CHARS.test(pid)) err('platform_order_id', 'platform_order_id must not contain line breaks or control characters');
    else if (pid.length > 120) err('platform_order_id', 'platform_order_id is longer than 120 characters');
    else platformOrderId = pid;
  }
  const orderNumber = single('order_number', 120);

  // customer
  const customerName = ((): Cell => {
    const v = single('customer_name', 120);
    return v === null ? undefined : v;
  })();
  const customerPhone = ((): Cell => {
    const v = raw('customer_phone');
    if (v === '') return undefined;
    if (!PHONE_RE.test(v) || v.replace(/\D/g, '').length < 7) {
      err('customer_phone', 'customer_phone is not a valid phone number (digits, optional leading +, spaces or hyphens)');
      return undefined;
    }
    return v;
  })();
  const customerEmail = ((): Cell => {
    const c = readCell(input.cells['customer_email']);
    if (c === undefined || c === null) return c;
    if (!EMAIL_RE.test(c) || c.length > 200) {
      err('customer_email', 'customer_email is not a valid email address');
      return undefined;
    }
    return c;
  })();
  const shippingAddress = ((): Cell => {
    const v = raw('shipping_address');
    if (v === '') return undefined;
    if (CONTROL_EXCEPT_LINEBREAK.test(v)) {
      err('shipping_address', 'shipping_address contains control characters');
      return undefined;
    }
    if (v.length < 5) {
      err('shipping_address', 'shipping_address is too short (at least 5 characters)');
      return undefined;
    }
    if (v.length > 500) {
      err('shipping_address', 'shipping_address is longer than 500 characters');
      return undefined;
    }
    return v;
  })();

  // item
  const sku = single('sku', 100);
  const variation = single('variation', 255);
  let quantity: number | null = null;
  const q = raw('quantity');
  if (q !== '') {
    if (!/^\d+$/.test(q)) err('quantity', 'quantity must be a whole number');
    else {
      const n = Number(q);
      if (n < 1 || n > BULK_MAX_QUANTITY) err('quantity', `quantity must be from 1 to ${BULK_MAX_QUANTITY}`);
      else quantity = n;
    }
  }
  const unitPriceCents = money('unit_price', 'unit_price');

  // order money
  const discountCents = money('discount', 'discount');
  const deliveryCents = money('delivery_charge', 'delivery_charge');
  const platformFeeCents = money('platform_fee', 'platform_fee');
  const totalCents = money('order_total', 'order_total');

  // payment / status
  const pmRaw = readCell(input.cells['payment_method']);
  let paymentMethod: Cell = pmRaw;
  if (typeof pmRaw === 'string') {
    if (CONTROL_CHARS.test(pmRaw)) {
      err('payment_method', 'payment_method must not contain line breaks or control characters');
      paymentMethod = undefined;
    } else if (pmRaw.length > 40) {
      err('payment_method', 'payment_method is longer than 40 characters');
      paymentMethod = undefined;
    }
  }
  let paymentStatus: PaymentStatusName | null = null;
  const ps = raw('payment_status').toUpperCase().replace(/[\s-]+/g, '_');
  if (ps !== '') {
    if ((PAYMENT_STATUS_NAMES as readonly string[]).includes(ps)) paymentStatus = ps as PaymentStatusName;
    else err('payment_status', `payment_status must be one of ${PAYMENT_STATUS_NAMES.join(', ')}`);
  }
  let status: OrderStatusName | null = null;
  const st = raw('status').toUpperCase().replace(/[\s-]+/g, '_');
  if (st !== '') {
    if ((ORDER_STATUS_NAMES as readonly string[]).includes(st)) status = st as OrderStatusName;
    else err('status', `status must be one of ${ORDER_STATUS_NAMES.join(', ')}`);
  }
  const deleteReason = ((): Cell => {
    const c = readCell(input.cells['delete_reason']);
    if (typeof c === 'string' && c.length > 500) {
      err('delete_reason', 'delete_reason is longer than 500 characters');
      return undefined;
    }
    return c;
  })();

  return {
    rowNumber: row, operation, platformName, platformKey, platformOrderId, orderNumber,
    customerName, customerPhone, customerEmail, shippingAddress,
    sku, variation, quantity, unitPriceCents, discountCents, deliveryCents, platformFeeCents, totalCents,
    paymentMethod, paymentStatus, status, deleteReason, present,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Grouping rows into orders
// ---------------------------------------------------------------------------------------------------------------------
export interface ParsedLine {
  row: number;
  sku: string;
  variation: string | null;
  quantity: number;
  unitPriceCents: number;
}

export interface ParsedOrder {
  groupIndex: number;
  rows: number[];
  operation: BulkOperation | null;
  platformName: string;
  platformKey: string;
  platformOrderId: string | null;
  orderNumber: string | null;
  customerName?: string;
  customerPhone?: string;
  customerEmail?: string | null;
  shippingAddress?: string;
  lines: ParsedLine[];
  /** UPDATE: true when at least one row carries item cells, i.e. the item list is being replaced. */
  itemsGiven: boolean;
  discountCents?: number;
  deliveryCents?: number;
  platformFeeCents?: number;
  declaredTotalCents?: number;
  paymentMethod?: string | null;
  paymentStatus?: PaymentStatusName;
  status?: OrderStatusName;
  deleteReason?: string | null;
  /** The column a problem about the identity is reported on. */
  identityField: 'platform_order_id' | 'order_number';
  /** Errors found without touching the database (syntax, consistency, required cells, money). */
  errors: BulkError[];
}

export const groupKeyOf = (platformKey: string, platformOrderId: string | null, orderNumber: string | null, row: number): string => {
  if (!platformKey) return `row\u0000${row}`;
  if (platformKey === BIKUBUY_KEY) {
    const n = (orderNumber ?? platformOrderId ?? '').toLowerCase();
    return n ? `${platformKey}\u0000no:${n}` : `row\u0000${row}`;
  }
  if (platformOrderId) return `${platformKey}\u0000id:${platformOrderId}`;
  if (orderNumber) return `${platformKey}\u0000no:${orderNumber.toLowerCase()}`;
  return `row\u0000${row}`;
};

export interface BuildOptions {
  /** Statuses a NEW order may be created in: PENDING plus every status reachable from PENDING in one allowed move. */
  createStatuses: readonly string[];
}

const DELETE_ALLOWED_FIELDS = new Set(['operation', 'platform', 'platform_order_id', 'order_number', 'delete_reason']);
const ORDER_LEVEL_TEXT = [
  ['customer_name', 'customerName'], ['customer_phone', 'customerPhone'], ['customer_email', 'customerEmail'],
  ['shipping_address', 'shippingAddress'], ['payment_method', 'paymentMethod'], ['delete_reason', 'deleteReason'],
] as const;
const ORDER_LEVEL_NUM = [
  ['discount', 'discountCents'], ['delivery_charge', 'deliveryCents'], ['platform_fee', 'platformFeeCents'], ['order_total', 'totalCents'],
] as const;

/** Total from exact cents: subtotal - discount + delivery + platform fee. */
export function computeTotalCents(
  lines: Array<{ quantity: number; unitPriceCents: number }>,
  discountCents: number,
  deliveryCents: number,
  platformFeeCents: number,
): { subtotalCents: number; totalCents: number } {
  const subtotalCents = lines.reduce((s, l) => s + l.quantity * l.unitPriceCents, 0);
  return { subtotalCents, totalCents: subtotalCents - discountCents + deliveryCents + platformFeeCents };
}

/** Pure money checks shared by CREATE and UPDATE. Messages are attached to the given row. */
export function moneyProblems(input: {
  lines: Array<{ quantity: number; unitPriceCents: number; row: number }>;
  discountCents: number;
  deliveryCents: number;
  platformFeeCents: number;
  declaredTotalCents?: number;
  discountRow: number;
  totalRow: number;
}): BulkError[] {
  const out: BulkError[] = [];
  let lineSum = 0;
  for (const l of input.lines) {
    const lineCents = l.quantity * l.unitPriceCents;
    if (lineCents > BULK_MAX_CENTS) {
      out.push({ row: l.row, field: 'unit_price', message: 'this line total is too large to store' });
      continue;
    }
    lineSum += lineCents;
  }
  if (out.length) return out;
  if (lineSum > BULK_MAX_CENTS) {
    out.push({ row: input.lines[0]?.row ?? input.discountRow, field: 'unit_price', message: 'the order subtotal is too large to store' });
    return out;
  }
  if (input.discountCents > lineSum) {
    out.push({ row: input.discountRow, field: 'discount', message: `discount (${formatCents(input.discountCents)}) is greater than the items subtotal (${formatCents(lineSum)})` });
  }
  const total = lineSum - input.discountCents + input.deliveryCents + input.platformFeeCents;
  if (total > BULK_MAX_CENTS) {
    out.push({ row: input.totalRow, field: 'order_total', message: 'the order total is too large to store' });
  } else if (input.declaredTotalCents !== undefined && input.declaredTotalCents !== total && input.discountCents <= lineSum) {
    out.push({
      row: input.totalRow,
      field: 'order_total',
      message: `order_total ${formatCents(input.declaredTotalCents)} does not match the computed total ${formatCents(total)} (items ${formatCents(lineSum)} - discount ${formatCents(input.discountCents)} + delivery_charge ${formatCents(input.deliveryCents)} + platform_fee ${formatCents(input.platformFeeCents)})`,
    });
  }
  return out;
}

export function buildBulkOrders(inputs: BulkRowInput[], opts: BuildOptions): ParsedOrder[] {
  const rowErrors = new Map<number, BulkError[]>();
  const parsed: ParsedRow[] = inputs.map((inp) => {
    const errs: BulkError[] = [];
    rowErrors.set(inp.rowNumber, errs);
    return parseRow(inp, errs);
  });

  // group (first appearance order)
  const groups: ParsedRow[][] = [];
  const index = new Map<string, number>();
  for (const r of parsed) {
    let orderNumber = r.orderNumber;
    let platformOrderId = r.platformOrderId;
    if (r.platformKey === BIKUBUY_KEY) {
      // Bikubuy: the platform order id IS the internal order number
      if (!orderNumber && platformOrderId) orderNumber = platformOrderId;
      if (!platformOrderId && orderNumber) platformOrderId = orderNumber;
    }
    const k = groupKeyOf(r.platformKey, platformOrderId, orderNumber, r.rowNumber);
    const at = index.get(k);
    if (at === undefined) {
      index.set(k, groups.length);
      groups.push([r]);
    } else groups[at].push(r);
  }

  return groups.map((g, groupIndex) => buildOne(g, groupIndex, rowErrors, opts));
}

function buildOne(g: ParsedRow[], groupIndex: number, rowErrors: Map<number, BulkError[]>, opts: BuildOptions): ParsedOrder {
  const first = g[0];
  const errors: BulkError[] = [];
  for (const r of g) errors.push(...(rowErrors.get(r.rowNumber) ?? []));
  const err = (row: number, field: string, message: string) => errors.push({ row, field, message });

  // operation: one per order
  const operation = first.operation;
  for (const r of g.slice(1)) {
    if (r.operation && operation && r.operation !== operation) {
      err(r.rowNumber, 'operation', `operation is ${r.operation} here but ${operation} on row ${first.rowNumber}: every row of one order must use the same operation`);
    }
  }

  // identity
  const bikubuy = first.platformKey === BIKUBUY_KEY;
  const orderNumber = g.map((r) => r.orderNumber).find((v) => v) ?? (bikubuy ? g.map((r) => r.platformOrderId).find((v) => v) ?? null : null);
  const platformOrderId = bikubuy ? orderNumber : g.map((r) => r.platformOrderId).find((v) => v) ?? null;
  if (bikubuy) {
    for (const r of g) {
      if (r.orderNumber && r.platformOrderId && r.orderNumber.toLowerCase() !== r.platformOrderId.toLowerCase()) {
        err(r.rowNumber, 'platform_order_id', 'for a website order platform_order_id is the order number: it must equal order_number (or be left blank)');
      }
    }
  }
  const identityField: 'platform_order_id' | 'order_number' = bikubuy || (!platformOrderId && orderNumber) ? 'order_number' : 'platform_order_id';
  if (!platformOrderId && !orderNumber) {
    err(first.rowNumber, 'platform_order_id', bikubuy ? 'order_number is required for a website order' : 'platform_order_id (or order_number) is required to identify the order');
  }
  // the identity cells must agree between rows
  for (const [field, pick] of [
    ['platform_order_id', (r: ParsedRow) => r.platformOrderId], ['order_number', (r: ParsedRow) => r.orderNumber],
  ] as const) {
    const canon = g.find((r) => pick(r));
    if (!canon) continue;
    for (const r of g) {
      const v = pick(r);
      if (v && v.toLowerCase() !== (pick(canon) as string).toLowerCase()) {
        err(r.rowNumber, field, `${field} differs from row ${canon.rowNumber}: all rows of one order must agree`);
      }
    }
  }

  // order-level cells: the first given value wins, a different later value is an error on that row
  const text: Record<string, Cell> = {};
  for (const [col, key] of ORDER_LEVEL_TEXT) {
    let canonRow = 0;
    for (const r of g) {
      const v = r[key];
      if (v === undefined) continue;
      if (canonRow === 0) {
        text[key] = v;
        canonRow = r.rowNumber;
      } else if (v !== text[key]) err(r.rowNumber, col, `${col} differs from row ${canonRow}: all rows of one order must agree`);
    }
  }
  const num: Record<string, number> = {};
  for (const [col, key] of ORDER_LEVEL_NUM) {
    let canonRow = 0;
    for (const r of g) {
      const v = r[key];
      if (v === null) continue;
      if (canonRow === 0) {
        num[key] = v;
        canonRow = r.rowNumber;
      } else if (v !== num[key]) err(r.rowNumber, col, `${col} differs from row ${canonRow}: all rows of one order must agree`);
    }
  }
  const pickEnum = <T extends string>(col: string, key: 'paymentStatus' | 'status'): T | undefined => {
    let canon: { v: T; row: number } | null = null;
    for (const r of g) {
      const v = r[key] as T | null;
      if (v === null) continue;
      if (!canon) canon = { v, row: r.rowNumber };
      else if (v !== canon.v) err(r.rowNumber, col, `${col} differs from row ${canon.row}: all rows of one order must agree`);
    }
    return canon?.v;
  };
  const paymentStatus = pickEnum<PaymentStatusName>('payment_status', 'paymentStatus');
  const status = pickEnum<OrderStatusName>('status', 'status');

  // lines
  const lines: ParsedLine[] = [];
  let itemsGiven = false;
  const seenSku = new Map<string, number>();
  for (const r of g) {
    const hasItemCells = r.sku !== null || r.variation !== null || r.quantity !== null || r.unitPriceCents !== null ||
      r.present.has('quantity') || r.present.has('unit_price');
    if (operation === 'DELETE') continue;
    if (!hasItemCells) {
      if (operation === 'CREATE') err(r.rowNumber, 'sku', 'every CREATE row needs an item: sku, quantity and unit_price');
      continue;
    }
    itemsGiven = true;
    if (r.sku === null) err(r.rowNumber, 'sku', 'sku is required on a row that has item cells');
    if (r.quantity === null && !r.present.has('quantity')) err(r.rowNumber, 'quantity', 'quantity is required on a row that has item cells');
    if (r.unitPriceCents === null && !r.present.has('unit_price')) err(r.rowNumber, 'unit_price', 'unit_price is required on a row that has item cells');
    if (r.sku !== null && r.quantity !== null && r.unitPriceCents !== null) {
      const k = skuKey(r.sku);
      const dupRow = seenSku.get(k);
      if (dupRow !== undefined) {
        err(r.rowNumber, 'sku', `SKU "${r.sku.slice(0, 60)}" is already on row ${dupRow} of this order: combine the quantities into one row`);
      } else {
        seenSku.set(k, r.rowNumber);
        if (lines.length >= BULK_MAX_LINES_PER_ORDER) {
          err(r.rowNumber, 'sku', `an order can have at most ${BULK_MAX_LINES_PER_ORDER} item rows`);
        } else lines.push({ row: r.rowNumber, sku: r.sku, variation: r.variation, quantity: r.quantity, unitPriceCents: r.unitPriceCents });
      }
    }
  }

  const order: ParsedOrder = {
    groupIndex,
    rows: g.map((r) => r.rowNumber),
    operation,
    platformName: first.platformName,
    platformKey: first.platformKey,
    platformOrderId,
    orderNumber,
    customerName: typeof text.customerName === 'string' ? text.customerName : undefined,
    customerPhone: typeof text.customerPhone === 'string' ? text.customerPhone : undefined,
    customerEmail: text.customerEmail === undefined ? undefined : (text.customerEmail as string | null),
    shippingAddress: typeof text.shippingAddress === 'string' ? text.shippingAddress : undefined,
    lines,
    itemsGiven,
    discountCents: num.discountCents,
    deliveryCents: num.deliveryCents,
    platformFeeCents: num.platformFeeCents,
    declaredTotalCents: num.totalCents,
    paymentMethod: text.paymentMethod === undefined ? undefined : (text.paymentMethod as string | null),
    paymentStatus,
    status,
    deleteReason: text.deleteReason === undefined ? undefined : (text.deleteReason as string | null),
    identityField,
    errors,
  };

  shapeChecks(order, g, opts);
  return order;
}

/** Rules that need only the order itself (no database). */
function shapeChecks(o: ParsedOrder, g: ParsedRow[], opts: BuildOptions) {
  const first = g[0].rowNumber;
  const err = (row: number, field: string, message: string) => o.errors.push({ row, field, message });
  const firstWith = (col: string) => g.find((r) => r.present.has(col))?.rowNumber ?? first;

  if (o.operation === 'CREATE') {
    if (o.platformKey === BIKUBUY_KEY) {
      err(first, 'platform', 'Website orders come from checkout or the Create Order screen, not from CSV');
    }
    if (o.orderNumber && o.platformKey !== BIKUBUY_KEY) {
      err(firstWith('order_number'), 'order_number', 'leave order_number blank on CREATE: CartStacks Scale assigns the internal number');
    }
    if (!o.customerName) err(first, 'customer_name', 'customer_name is required on CREATE');
    if (!o.customerPhone) err(first, 'customer_phone', 'customer_phone is required on CREATE');
    if (!o.shippingAddress) err(first, 'shipping_address', 'shipping_address is required on CREATE');
    if (o.customerEmail === null) err(firstWith('customer_email'), 'customer_email', `${CLEAR_TOKEN} only makes sense on UPDATE`);
    if (o.deleteReason !== undefined) err(firstWith('delete_reason'), 'delete_reason', 'delete_reason is only for DELETE rows');
    if (o.lines.length === 0 && !o.errors.some((e) => e.field === 'sku' || e.field === 'quantity' || e.field === 'unit_price')) {
      err(first, 'sku', 'a CREATE order needs at least one item');
    }
    if (o.status && !opts.createStatuses.includes(o.status)) {
      err(firstWith('status'), 'status',
        `a new order cannot be created directly as ${o.status}. Use ${opts.createStatuses.join(' or ')}, then move it with an UPDATE row`);
    }
    if (o.lines.length > 0 && !o.errors.some((e) => ['sku', 'quantity', 'unit_price'].includes(e.field))) {
      o.errors.push(...moneyProblems({
        lines: o.lines, discountCents: o.discountCents ?? 0, deliveryCents: o.deliveryCents ?? 0,
        platformFeeCents: o.platformFeeCents ?? 0, declaredTotalCents: o.declaredTotalCents,
        discountRow: firstWith('discount'), totalRow: firstWith('order_total'),
      }));
    }
  } else if (o.operation === 'UPDATE') {
    if (o.deleteReason !== undefined) err(firstWith('delete_reason'), 'delete_reason', 'delete_reason is only for DELETE rows');
  } else if (o.operation === 'DELETE') {
    if (g.length > 1) {
      err(g[1].rowNumber, 'operation', 'a DELETE order needs exactly one row (it has no items)');
    }
    for (const r of g) {
      for (const col of r.present) {
        if (!DELETE_ALLOWED_FIELDS.has(col)) err(r.rowNumber, col, `${col} must be blank on a DELETE row (only platform, platform_order_id, order_number and delete_reason are used)`);
      }
    }
  }
}

/** Pure: the FINAL figures of an order after an UPDATE, from the items it will have and the cells that were / were not given. */
export function finalMoney(
  live: { discountCents: number; deliveryCents: number; platformFeeCents: number },
  given: { discountCents?: number; deliveryCents?: number },
  items: Array<{ quantity: number; unitPriceCents: number }>,
) {
  const discountCents = given.discountCents ?? live.discountCents;
  const deliveryCents = given.deliveryCents ?? live.deliveryCents;
  return { discountCents, deliveryCents, platformFeeCents: live.platformFeeCents, ...computeTotalCents(items, discountCents, deliveryCents, live.platformFeeCents) };
}

// ---------------------------------------------------------------------------------------------------------------------
// UPDATE diff (what an UPDATE row would change). Customer values are never copied into the diff.
// ---------------------------------------------------------------------------------------------------------------------
export interface LiveOrderState {
  customerName: string;
  customerPhone: string;
  customerEmail: string | null;
  shippingAddress: string;
  status: string;
  paymentStatus: string;
  paymentMethod: string | null;
  discountCents: number;
  deliveryCents: number;
  platformFeeCents: number;
  totalCents: number;
  items: Array<{ variationId: string | null; quantity: number; unitPriceCents: number }>;
}
export interface ResolvedLine { variationId: string; quantity: number; unitPriceCents: number }

export interface OrderChange {
  field: string;
  before: string | null;
  after: string | null;
  /** true when the values are customer data and are therefore not stored in the preview. */
  masked?: boolean;
}

export interface UpdateDiff {
  changes: OrderChange[];
  detailFields: string[]; // customer / address / payment method cells that differ
  moneyFields: string[]; // items / discount / delivery_charge that differ
  statusChange: { from: string; to: OrderStatusName } | null;
  paymentChange: { from: string; to: PaymentStatusName } | null;
}

export function diffUpdate(live: LiveOrderState, o: ParsedOrder, resolved: ResolvedLine[] | null): UpdateDiff {
  const changes: OrderChange[] = [];
  const detailFields: string[] = [];
  const moneyFields: string[] = [];
  const maskedText = (field: string, cur: string | null, next: string | undefined) => {
    if (next !== undefined && next !== (cur ?? '')) {
      detailFields.push(field);
      changes.push({ field, before: null, after: null, masked: true });
    }
  };
  maskedText('customer_name', live.customerName, o.customerName);
  maskedText('customer_phone', live.customerPhone, o.customerPhone);
  maskedText('shipping_address', live.shippingAddress, o.shippingAddress);
  if (o.customerEmail !== undefined && (o.customerEmail ?? null) !== (live.customerEmail ?? null)) {
    detailFields.push('customer_email');
    changes.push({ field: 'customer_email', before: null, after: null, masked: true });
  }
  if (o.paymentMethod !== undefined && (o.paymentMethod ?? null) !== (live.paymentMethod ?? null)) {
    detailFields.push('payment_method');
    changes.push({ field: 'payment_method', before: live.paymentMethod, after: o.paymentMethod ?? null });
  }
  if (o.discountCents !== undefined && o.discountCents !== live.discountCents) {
    moneyFields.push('discount');
    changes.push({ field: 'discount', before: formatCents(live.discountCents), after: formatCents(o.discountCents) });
  }
  if (o.deliveryCents !== undefined && o.deliveryCents !== live.deliveryCents) {
    moneyFields.push('delivery_charge');
    changes.push({ field: 'delivery_charge', before: formatCents(live.deliveryCents), after: formatCents(o.deliveryCents) });
  }
  if (resolved) {
    const sig = (a: Array<{ v: string | null; q: number; p: number }>) =>
      a.map((x) => `${x.v}|${x.q}|${x.p}`).sort().join(';');
    const before = sig(live.items.map((i) => ({ v: i.variationId, q: i.quantity, p: i.unitPriceCents })));
    const after = sig(resolved.map((i) => ({ v: i.variationId, q: i.quantity, p: i.unitPriceCents })));
    if (before !== after) {
      moneyFields.push('items');
      changes.push({ field: 'items', before: `${live.items.length} item(s)`, after: `${resolved.length} item(s)` });
    }
  }
  let statusChange: UpdateDiff['statusChange'] = null;
  if (o.status && o.status !== live.status) {
    statusChange = { from: live.status, to: o.status };
    changes.push({ field: 'status', before: live.status, after: o.status });
  }
  let paymentChange: UpdateDiff['paymentChange'] = null;
  if (o.paymentStatus && o.paymentStatus !== live.paymentStatus) {
    paymentChange = { from: live.paymentStatus, to: o.paymentStatus };
    changes.push({ field: 'payment_status', before: live.paymentStatus, after: o.paymentStatus });
  }
  return { changes, detailFields, moneyFields, statusChange, paymentChange };
}

/** Statuses a new order can be created in: PENDING + one allowed move from PENDING. */
export const creatableStatuses = (transitions: Record<string, readonly string[]>): string[] => ['PENDING', ...(transitions.PENDING ?? [])];

// ---------------------------------------------------------------------------------------------------------------------
// CSV writing (template, sample, error report, failed rows)
// ---------------------------------------------------------------------------------------------------------------------
/** A spreadsheet would run a text cell that starts with = + - @ as a formula. Plain numbers are left alone. */
export function guardFormula(value: string): string {
  if (/^[=+\-@\t\r]/.test(value) && !/^[+-]?\d+(\.\d+)?$/.test(value)) return `'${value}`;
  return value;
}

export function csvCell(value: unknown): string {
  const s = value === undefined || value === null ? '' : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(header: readonly string[], rows: ReadonlyArray<Record<string, unknown>>, guard = false): string {
  const lines = [header.map(csvCell).join(',')];
  for (const r of rows) lines.push(header.map((h) => csvCell(guard ? guardFormula(String(r[h] ?? '')) : r[h])).join(','));
  // UTF-8 BOM so Excel shows Bangla text correctly; CRLF line ends
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

export const BULK_TEMPLATE_FILE = 'cartstacks-scale-bulk-orders-template.csv';
export const BULK_SAMPLE_FILE = 'cartstacks-scale-bulk-orders-sample.csv';

export const templateCsv = (): string => toCsv(TEMPLATE_COLUMNS, []);

export type SampleRow = Partial<Record<BulkColumn, string>>;
// Fictional, realistic data. The SKUs and order ids are EXAMPLES: replace them with real ones (a SKU that is not in your
// catalogue, or an UPDATE / DELETE of an order that does not exist, is reported on its row at preview).
export const SAMPLE_ROWS: readonly SampleRow[] = [
  // 1) CREATE, 2 items, discount + delivery + platform fee, created PENDING / UNPAID (total = 1200 - 100 + 60 + 20)
  { operation: 'CREATE', platform: 'Daraz', platform_order_id: 'DRZ-100245', customer_name: 'Rahim Uddin', customer_phone: '01712345678',
    customer_email: 'rahim@example.com', shipping_address: 'House 12, Road 5, Dhanmondi, Dhaka 1209',
    sku: 'TS-RED-M', variation: 'Red / M', quantity: '2', unit_price: '450', discount: '100', delivery_charge: '60',
    platform_fee: '20', order_total: '1180', payment_method: 'Cash on delivery', payment_status: 'UNPAID', status: 'PENDING' },
  { operation: 'CREATE', platform: 'Daraz', platform_order_id: 'DRZ-100245', customer_name: 'Rahim Uddin', customer_phone: '01712345678',
    shipping_address: 'House 12, Road 5, Dhanmondi, Dhaka 1209', sku: 'CAP-01', quantity: '1', unit_price: '300' },
  // 2) CREATE, one item, decimal price, Bangla name, comma + quote + 2-line address, created already CONFIRMED and PAID
  { operation: 'CREATE', platform: 'Facebook Shop', platform_order_id: 'FB-2026-0318', customer_name: 'করিম হোসেন', customer_phone: '01611223344',
    shipping_address: 'Village: Char "Kuri", Post: Ghior\nManikganj', sku: 'MUG-WHT-STD', quantity: '3', unit_price: '199.50',
    delivery_charge: '120', payment_method: 'bKash', payment_status: 'PAID', status: 'CONFIRMED' },
  // 3) UPDATE by platform order id: only status and payment (blank cells keep the current values)
  { operation: 'UPDATE', platform: 'Daraz', platform_order_id: 'DRZ-100199', status: 'CONFIRMED', payment_status: 'PAID' },
  // 4) UPDATE by internal order number: correct the address and replace the item list (every item the order should have)
  { operation: 'UPDATE', platform: 'Daraz', order_number: 'BK-000321', shipping_address: 'Flat 4B, 22 Lake Road, Sylhet',
    sku: 'SHOE-BLU-42', quantity: '1', unit_price: '2800' },
  { operation: 'UPDATE', platform: 'Daraz', order_number: 'BK-000321', sku: 'SOCK-WHT-L', quantity: '2', unit_price: '150' },
  // 5) DELETE of a Bikubuy website order that is already cancelled
  { operation: 'DELETE', platform: 'Bikubuy', order_number: 'BK-000187', delete_reason: 'Duplicate test order' },
];

/**
 * 11EK - the ILLUSTRATIVE rows above (used by the field guide to show UPDATE / DELETE). They name SKUs and orders that only
 * exist in an example, so this file is never served as the downloadable sample: it would fail preview on any real catalogue.
 * The downloadable sample is built from the live catalogue (buildSampleRows) and goes through the exact same preview rules.
 */
export const illustrativeCsv = (): string => toCsv(TEMPLATE_COLUMNS, SAMPLE_ROWS as ReadonlyArray<Record<string, unknown>>);

export interface SampleVariation {
  sku: string;
  /** current selling price of the variation, used as a realistic unit price */
  price: number;
}

/**
 * 11EK - a DOWNLOADABLE SAMPLE THAT PASSES REAL VALIDATION. Built from real catalogue SKUs (caller passes distinct, unambiguous
 * ones) so its CREATE rows resolve, with a `stamp` in every platform order id so each download is a fresh set of orders
 * (re-uploading the SAME file is what shows the duplicate check). CREATE only, PENDING / UNPAID: it needs only the
 * "orders.import" permission, and confirming it can never delete or alter an existing order. Totals are computed here in
 * integer cents, exactly as the importer re-computes them, so order_total always agrees.
 */
export function buildSampleRows(catalogue: readonly SampleVariation[], stamp: string): SampleRow[] {
  const items = catalogue.filter((v) => v.sku && skuKey(v.sku) !== '');
  if (items.length === 0) return [];
  const safeStamp = String(stamp).replace(/[^A-Za-z0-9]/g, '').slice(0, 14) || '0';
  const at = (i: number) => items[i % items.length];
  const cents = (price: number): number => {
    const c = Math.round(Number(price) * 100);
    return Number.isFinite(c) && c > 0 && c <= 99_999_999 ? c : 10_000; // unusable catalogue price -> a plain 100.00
  };
  const fmt = (c: number) => (c % 100 === 0 ? String(c / 100) : (c / 100).toFixed(2));
  const rows: SampleRow[] = [];

  type Draft = {
    platform: string; id: string; name: string; phone: string; email?: string; address: string;
    lines: Array<{ v: SampleVariation; qty: number }>; discountPct: number; delivery: number; fee: number; method: string;
  };
  const drafts: Draft[] = [
    {
      platform: 'Daraz', id: `DRZ-${safeStamp}-001`, name: 'Rahim Uddin', phone: '01712345678', email: 'rahim@example.com',
      address: 'House 12, Road 5, Dhanmondi, Dhaka 1209', lines: [{ v: at(0), qty: 2 }, ...(items.length > 1 ? [{ v: at(1), qty: 1 }] : [])],
      discountPct: 10, delivery: 6000, fee: 2000, method: 'Cash on delivery',
    },
    {
      platform: 'Facebook Shop', id: `FB-${safeStamp}-002`, name: 'করিম হোসেন', phone: '01611223344',
      address: 'Village: Char "Kuri", Post: Ghior\nManikganj', lines: [{ v: at(items.length > 2 ? 2 : 0), qty: 3 }],
      discountPct: 0, delivery: 12000, fee: 0, method: 'bKash',
    },
    {
      platform: 'Daraz', id: `DRZ-${safeStamp}-003`, name: 'Nusrat Jahan', phone: '+8801811223355',
      address: 'Flat 4B, 22 Lake Road, Sylhet 3100', lines: [{ v: at(items.length > 1 ? 1 : 0), qty: 1 }],
      discountPct: 0, delivery: 8000, fee: 0, method: 'Cash on delivery',
    },
  ];
  for (const d of drafts) {
    const sub = d.lines.reduce((s, l) => s + cents(l.v.price) * l.qty, 0);
    // MINI PHASE 00D-A (D2): the sample discount is a calculated money amount, so it is a WHOLE taka: the 00B rule (price-calc.util
    // roundAmount = float-noise strip + Math.round, once), inlined because this file has no imports; expressed in paisa (x100).
    // The old Math.floor on paisa produced fractional-taka discounts such as 241.50.
    const discountTaka = Math.round(Number(((sub * d.discountPct) / 10000).toPrecision(15)));
    const discount = Math.min(sub, discountTaka * 100);
    const total = sub - discount + d.delivery + d.fee;
    d.lines.forEach((l, i) => {
      const first = i === 0;
      rows.push({
        operation: 'CREATE', platform: d.platform, platform_order_id: d.id, customer_name: d.name, customer_phone: d.phone,
        ...(d.email ? { customer_email: d.email } : {}), shipping_address: d.address,
        sku: l.v.sku, quantity: String(l.qty), unit_price: fmt(cents(l.v.price)),
        // order-level cells are written once (a blank repeat is accepted; a differing repeat is an error)
        ...(first ? { discount: fmt(discount), delivery_charge: fmt(d.delivery), platform_fee: fmt(d.fee), order_total: fmt(total),
          payment_method: d.method, payment_status: 'UNPAID', status: 'PENDING' } : {}),
      });
    });
  }
  return rows;
}

export const sampleCsv = (catalogue?: readonly SampleVariation[], stamp = '0'): string =>
  toCsv(TEMPLATE_COLUMNS, (catalogue ? buildSampleRows(catalogue, stamp) : (SAMPLE_ROWS as readonly SampleRow[])) as ReadonlyArray<Record<string, unknown>>);

// ---------------------------------------------------------------------------------------------------------------------
// FIELD GUIDE (11EK): what each template column means, for the upload page. One source of truth next to the parser.
// ---------------------------------------------------------------------------------------------------------------------
export interface FieldGuideEntry {
  column: BulkColumn;
  required: 'always' | 'create' | 'update-delete-identity' | 'optional';
  summary: string;
  example: string;
}
export const FIELD_GUIDE: readonly FieldGuideEntry[] = [
  { column: 'operation', required: 'always', summary: 'What to do with this order: CREATE, UPDATE or DELETE. Every row of one order uses the same operation.', example: 'CREATE' },
  { column: 'platform', required: 'always', summary: 'Where the order was placed (3-60 letters, numbers, space . _ -). Use the Bikubuy channel value only to UPDATE or DELETE a website order; website orders cannot be created from CSV.', example: 'Daraz' },
  { column: 'platform_order_id', required: 'create', summary: "The platform's own order id. With the platform it identifies the order, so the same id can never be imported twice. For UPDATE / DELETE give this or order_number.", example: 'DRZ-100245' },
  { column: 'order_number', required: 'update-delete-identity', summary: 'Website order number. Leave blank on CREATE (CartStacks Scale assigns it). Use it to UPDATE / DELETE an existing order.', example: 'BK-000321' },
  { column: 'customer_name', required: 'create', summary: 'Customer full name (max 120).', example: 'Rahim Uddin' },
  { column: 'customer_phone', required: 'create', summary: 'Phone number: digits, optional leading +, spaces or hyphens (7+ digits).', example: '01712345678' },
  { column: 'customer_email', required: 'optional', summary: 'Valid e-mail address. Type [clear] on UPDATE to remove it.', example: 'rahim@example.com' },
  { column: 'shipping_address', required: 'create', summary: 'Delivery address, at least 5 characters (max 500). Put it in quotes if it contains commas or a line break.', example: 'House 12, Road 5, Dhanmondi, Dhaka 1209' },
  { column: 'sku', required: 'create', summary: 'The SKU of the product variation, exactly as in your catalogue. One CSV row per item: repeat the order cells on each item row (or leave them blank).', example: 'TS-RED-M' },
  { column: 'variation', required: 'optional', summary: 'Optional cross-check of the variation text (for example "Red / M"). Must match the SKU when given.', example: 'Red / M' },
  { column: 'quantity', required: 'create', summary: 'Whole number, 1 or more.', example: '2' },
  { column: 'unit_price', required: 'create', summary: 'Price per unit that the platform charged, plain amount like 450 or 199.50 (no currency symbol, no comma).', example: '450' },
  { column: 'discount', required: 'optional', summary: 'Total discount of the order (not more than the items total).', example: '100' },
  { column: 'delivery_charge', required: 'optional', summary: 'Delivery charge of the order.', example: '60' },
  { column: 'platform_fee', required: 'optional', summary: 'Platform fee charged to the customer. Cannot be changed later by CSV.', example: '20' },
  { column: 'order_total', required: 'optional', summary: 'Safety check: items - discount + delivery + platform fee. If it does not match, the row is reported instead of imported.', example: '1180' },
  { column: 'payment_method', required: 'optional', summary: 'Free text such as Cash on delivery or bKash (max 40).', example: 'bKash' },
  { column: 'payment_status', required: 'optional', summary: 'UNPAID, PAID, PARTIALLY_PAID, REFUNDED or FAILED. Needs the permission to record payments. Default UNPAID.', example: 'UNPAID' },
  { column: 'status', required: 'optional', summary: 'Order status. A new order starts PENDING; other statuses follow the normal status rules and permissions.', example: 'PENDING' },
  { column: 'delete_reason', required: 'optional', summary: 'Only for DELETE: why the order is deleted. Only cancelled website orders can be deleted; deleted orders can be restored.', example: 'Duplicate test order' },
];

export const ERROR_REPORT_COLUMNS = ['row_number', 'order', 'operation', 'outcome', 'field', 'reason', 'value'] as const;
export interface ErrorReportItem {
  row: number;
  order: string;
  operation: string | null;
  outcome: string;
  field: string;
  reason: string;
  /** The current cell value, only for columns that hold no customer data. */
  value?: string | null;
}
export function errorReportCsv(items: readonly ErrorReportItem[]): string {
  const sorted = [...items].sort((a, b) => a.row - b.row || a.field.localeCompare(b.field));
  return toCsv(ERROR_REPORT_COLUMNS, sorted.map((i) => ({
    row_number: i.row, order: i.order, operation: i.operation ?? '', outcome: i.outcome, field: i.field, reason: i.reason, value: i.value ?? '',
  })), true);
}

/** The original rows of orders that did not go through, template layout plus `import_error`: fix and upload again. */
export function failedRowsCsv(rows: ReadonlyArray<{ cells: Record<string, string>; message: string }>): string {
  const header = [...TEMPLATE_COLUMNS, 'import_error'];
  return toCsv(header, rows.map((r) => ({ ...r.cells, import_error: r.message })), true);
}

export const valueForReport = (field: string, cells: Record<string, string> | undefined): string | null => {
  if (!cells || PII_COLUMNS.includes(field)) return null;
  const v = cells[field];
  return v === undefined || v === '' ? null : v.slice(0, 100);
};
