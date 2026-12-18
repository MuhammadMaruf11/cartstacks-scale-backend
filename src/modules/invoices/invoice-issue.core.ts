/**
 * 12C-A-F3 - collision-safe invoice issuing. Dependency free (no Nest / Prisma value imports) so it runs under plain node tests.
 *
 * Why this exists
 *  - The old number was `INV-YYYYMM-` + 5 chars of Math.random(): ~60M values per month and a non-cryptographic source.
 *  - ensureInvoice() runs INSIDE the order transaction. In PostgreSQL a unique violation (P2002) aborts the whole transaction,
 *    so "catch P2002 and retry" is impossible there. A plain create() also cannot tell "orderId taken" from "number taken".
 *
 * How it works
 *  - The insert is `INSERT ... ON CONFLICT DO NOTHING` (Prisma createMany + skipDuplicates). A conflict on EITHER unique
 *    constraint (orderId or invoiceNumber) inserts nothing and aborts nothing, so it is safe inside a transaction.
 *  - After a no-op insert the order is re-read: an invoice there means a concurrent request won (reuse it, never a second
 *    invoice for the order); no invoice means the NUMBER collided, so a fresh number is drawn and the insert is retried.
 *  - The unique constraints stay the single authority. Nothing here weakens them.
 */
import { randomInt } from 'node:crypto';

// 32 symbols: no 0/O/1/I/L, so a number read aloud or typed from paper is not ambiguous.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
/** 8 symbols x 5 bits = 40 bits. Legacy numbers have a 5-char suffix, so a new number can never equal an old one. */
export const INVOICE_NUMBER_SUFFIX_LENGTH = 8;
export const INVOICE_ISSUE_MAX_ATTEMPTS = 8;

export function generateInvoiceNumber(now: Date = new Date(), pick: (max: number) => number = randomInt): string {
  const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`;
  let suffix = '';
  for (let i = 0; i < INVOICE_NUMBER_SUFFIX_LENGTH; i++) suffix += ALPHABET[pick(ALPHABET.length)];
  return `INV-${stamp}-${suffix}`;
}

/** The slice of a Prisma client (PrismaService or a TransactionClient) the issuer needs. */
export interface InvoiceIssueClient {
  invoice: {
    findUnique(args: { where: { orderId: string } }): Promise<any>;
    createMany(args: { data: Array<{ orderId: string; invoiceNumber: string; snapshot: any }>; skipDuplicates: boolean }): Promise<{ count: number }>;
  };
}

export interface IssueInvoiceInput {
  orderId: string;
  snapshot: unknown;
  /** Test seam; production always uses generateInvoiceNumber(). */
  nextNumber?: () => string;
  maxAttempts?: number;
}

export interface IssueInvoiceResult {
  invoice: any;
  /** true only when THIS call inserted the row (the caller that gets true writes the "issued" audit entry). */
  created: boolean;
}

export class InvoiceIssueExhaustedError extends Error {
  // explicit fields (no constructor parameter properties) so the file also runs under plain node type-stripping
  readonly orderId: string;
  readonly attempts: number;
  constructor(orderId: string, attempts: number) {
    super(`Could not allocate a unique invoice number for order ${orderId} after ${attempts} attempts`);
    this.name = 'InvoiceIssueExhaustedError';
    this.orderId = orderId;
    this.attempts = attempts;
  }
}

export async function issueInvoiceOnce(client: InvoiceIssueClient, input: IssueInvoiceInput): Promise<IssueInvoiceResult> {
  const next = input.nextNumber ?? (() => generateInvoiceNumber());
  const attempts = input.maxAttempts ?? INVOICE_ISSUE_MAX_ATTEMPTS;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const existing = await client.invoice.findUnique({ where: { orderId: input.orderId } });
    if (existing) return { invoice: existing, created: false };
    const inserted = await client.invoice.createMany({
      data: [{ orderId: input.orderId, invoiceNumber: next(), snapshot: input.snapshot }],
      skipDuplicates: true,
    });
    // Read back either way: the row we just inserted, or the winner of the race for this order.
    const row = await client.invoice.findUnique({ where: { orderId: input.orderId } });
    if (row) return { invoice: row, created: inserted.count === 1 };
    // Nothing inserted and still no invoice for the order => the invoiceNumber collided. Draw another and go again.
  }
  throw new InvoiceIssueExhaustedError(input.orderId, attempts);
}
