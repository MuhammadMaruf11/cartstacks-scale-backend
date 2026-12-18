/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * PHASE 09A — the real, READ-ONLY store behind the CSV archive engine. It only calls findMany / count reads: there is no
 * create / update / delete / upsert / raw SQL anywhere in this file (a test scans for that).
 *
 * SNAPSHOT: `withSnapshot` runs the whole read phase of an archive inside ONE interactive Prisma transaction with isolation level
 * REPEATABLE READ. In PostgreSQL that means every query of the transaction sees the database exactly as it was when the first
 * query ran (the snapshot is taken at the first statement, not at BEGIN): orders, items, payments, invoices, events, ledger rows
 * and every reference file come from the same moment, even while the shop keeps taking orders. Readers never block writers.
 *
 * Costs and limits (by design):
 *  - One database connection is held for the length of the read phase. Only one archive generation runs at a time (file lock), a
 *    preview holds a connection only for a few count queries, so the module can use at most one long-lived connection.
 *  - Long-lived snapshots keep old row versions from being vacuumed while they last, so the read phase is bounded by
 *    CSV_ARCHIVE_SNAPSHOT_TIMEOUT_MS (default 10 minutes). The ZIP is built AFTER the transaction has ended.
 *  - If the transaction times out or is closed by the database/pooler, Prisma throws; that is reported as a FAILED archive.
 *    There is no fallback to separate per-chunk reads: a package is either one snapshot or it does not exist.
 * This design has NOT been run against a real PostgreSQL server in this delivery (see the report / docs).
 */
import type { PrismaService } from '../../prisma/prisma.service';
import { CsvArchiveError } from './csv-archive.engine';
import type { ArchiveSelection, ChunkRows, CsvArchiveStore, Cursor, SelectionSummary, SnapshotReader } from './csv-archive.engine';
import { CHILD_TABLES, ORDERS, REFERENCE_SPECS, selectOf } from './csv-archive.tables';
import type { RefKind } from './csv-archive.tables';

const SAMPLE = 20;

/** `YYYY-MM-DD` -> UTC midnight (validated by the service before it gets here). */
export const dayStart = (d: string): Date => new Date(`${d}T00:00:00.000Z`);
export const nextDayStart = (d: string): Date => new Date(dayStart(d).getTime() + 24 * 60 * 60 * 1000);

/** The one place the selection becomes a query. Deleted and offloaded orders are handled separately (see `scope`). */
export function selectionWhere(sel: ArchiveSelection): Record<string, unknown> {
  if (sel.mode === 'SELECTED') return { id: { in: sel.orderIds ?? [] } };
  const createdAt: Record<string, Date> = {};
  if (sel.createdFrom) createdAt.gte = dayStart(sel.createdFrom);
  if (sel.createdTo) createdAt.lt = nextDayStart(sel.createdTo);
  return { ...(Object.keys(createdAt).length ? { createdAt } : {}), ...(sel.status ? { status: sel.status } : {}) };
}
export const eligibleWhere = (sel: ArchiveSelection) => ({ AND: [selectionWhere(sel), { deletedAt: null }, { offloadedAt: null }] });

export const DEFAULT_SNAPSHOT_TIMEOUT_MS = 10 * 60 * 1000;

/** The reads of one snapshot. `client` is the transaction client: this class never touches the plain PrismaService. */
export class PrismaSnapshotReader implements SnapshotReader {
  private readonly client: any;
  constructor(client: any) { this.client = client; }

  async summarize(sel: ArchiveSelection): Promise<SelectionSummary> {
    const p = this.client;
    const base = selectionWhere(sel);
    const eligible = eligibleWhere(sel);
    const offloadedWhere = { AND: [base, { deletedAt: null }, { offloadedAt: { not: null } }] };
    const deletedWhere = { AND: [base, { deletedAt: { not: null } }] };
    // sequential on purpose: one transaction = one connection, and the order of reads inside a snapshot does not matter
    const eligibleOrders = await p.order.count({ where: eligible });
    const offloaded = await p.order.count({ where: offloadedWhere });
    const softDeleted = await p.order.count({ where: deletedWhere });
    const offloadedRows = await p.order.findMany({ where: offloadedWhere, select: { id: true }, orderBy: { id: 'asc' }, take: SAMPLE });
    const deletedRows = await p.order.findMany({ where: deletedWhere, select: { id: true }, orderBy: { id: 'asc' }, take: SAMPLE });
    let missing: string[] = [];
    if (sel.mode === 'SELECTED') {
      const ids = sel.orderIds ?? [];
      const found = new Set<string>();
      for (let i = 0; i < ids.length; i += 1000) {
        const rows = await p.order.findMany({ where: { id: { in: ids.slice(i, i + 1000) } }, select: { id: true } });
        for (const r of rows) found.add(r.id);
      }
      missing = ids.filter((id) => !found.has(id)).slice(0, SAMPLE);
    }
    // estimated related rows (relations that exist in the schema can be counted without listing ids)
    const rel = { order: eligible };
    const items = await p.orderItem.count({ where: rel });
    const payments = await p.payment.count({ where: rel });
    const invoices = await p.invoice.count({ where: rel });
    return {
      eligibleOrders, excluded: { offloaded, softDeleted },
      offloadedSample: offloadedRows.map((r: any) => r.id), deletedSample: deletedRows.map((r: any) => r.id), missingSelectedIds: missing,
      expectedCounts: { orders: eligibleOrders, order_items: items, payments, invoices },
    };
  }

  async readChunk(sel: ArchiveSelection, after: Cursor | null, size: number): Promise<ChunkRows> {
    const tx = this.client;
    const keyset = after ? { OR: [{ createdAt: { gt: after.createdAt } }, { createdAt: after.createdAt, id: { gt: after.id } }] } : {};
    const orders = await tx.order.findMany({
      where: { AND: [eligibleWhere(sel), keyset] }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: size, select: selectOf(ORDERS),
    });
    const children: Record<string, any[]> = {};
    if (orders.length) {
      const ids = orders.map((o: any) => o.id);
      const delegates: Record<string, string> = {
        order_items: 'orderItem', payments: 'payment', invoices: 'invoice', order_events: 'orderEvent', stock_ledger: 'stockLedger',
        invoice_deliveries: 'invoiceDelivery', order_print_logs: 'orderPrintLog',
      };
      for (const { def, orderColumn } of CHILD_TABLES) {
        children[def.entity] = await tx[delegates[def.entity]].findMany({ where: { [orderColumn]: { in: ids } }, select: selectOf(def), orderBy: { id: 'asc' } });
      }
    }
    return { orders, children };
  }

  async readRefs(kind: RefKind, ids: string[]): Promise<any[]> {
    if (!ids.length) return [];
    const spec = REFERENCE_SPECS.find((r) => r.kind === kind);
    if (!spec) throw new CsvArchiveError('FAILED', `Unknown reference kind ${String(kind)}.`);
    return this.client[spec.delegate].findMany({ where: { id: { in: ids } }, select: selectOf(spec.def), orderBy: { id: 'asc' } });
  }
}

export class PrismaCsvArchiveStore implements CsvArchiveStore {
  readonly snapshotDescription = 'PostgreSQL transaction with isolation level REPEATABLE READ (one transaction for the whole read phase, via Prisma interactive transaction)';
  private readonly prisma: PrismaService;
  private readonly timeoutMs: number;
  constructor(prisma: PrismaService, timeoutMs: number = DEFAULT_SNAPSHOT_TIMEOUT_MS) { this.prisma = prisma; this.timeoutMs = timeoutMs; }

  async withSnapshot<T>(fn: (reader: SnapshotReader) => Promise<T>): Promise<T> {
    const p: any = this.prisma;
    try {
      return await p.$transaction(async (tx: any) => fn(new PrismaSnapshotReader(tx)), { isolationLevel: 'RepeatableRead', timeout: this.timeoutMs, maxWait: 10_000 });
    } catch (e) {
      if (e instanceof CsvArchiveError) throw e;
      const code = (e as any)?.code;
      const msg = e instanceof Error ? e.message : '';
      // P2028: transaction API error (timeout / already closed); P2034: write conflict or deadlock; 40001/40P01 forwarded by the driver
      if (code === 'P2028' || code === 'P2034' || /transaction (already )?closed|transaction .*timeout|expired transaction/i.test(msg)) {
        throw new CsvArchiveError('FAILED', 'The consistent database snapshot could not be held until the export finished (transaction timed out or was closed). Nothing was stored. Narrow the selection and try again.');
      }
      throw e;
    }
  }
}
