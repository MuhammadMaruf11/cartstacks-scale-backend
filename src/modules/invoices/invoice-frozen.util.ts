/**
 * 12CF-Final - offloaded-order rules for ISSUED invoices (one place, used by export, print and send):
 *   deleted order            -> never exported / printed / sent (unchanged; restore it first)
 *   offloaded, has invoice   -> allowed: the invoice is an immutable snapshot (items, totals, customer, seller), so preview, PDF,
 *                               print, export and email all work. Only the order's line items / structured address moved to the package.
 *   offloaded, no invoice    -> cannot be issued (restore first; unchanged)
 *   offloaded, invoice WITHOUT a frozen snapshot (issued before snapshots existed) -> its items are in the archive package, so the
 *                               invoice cannot be reproduced: refused with a clear reason (never an invoice with no items)
 */
export const OFFLOADED_NO_SNAPSHOT_REASON =
  'The order is offloaded and this invoice has no frozen snapshot (it predates snapshots), so its items are only in the archive package; restore the order first';

/** Which of these invoice ids carry a version-1 snapshot. Reads the (large) snapshot column only for the ids asked about. */
export async function frozenInvoiceIds(prisma: any, invoiceIds: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (let i = 0; i < invoiceIds.length; i += 100) {
    const rows: Array<{ id: string; snapshot: any }> = await prisma.invoice.findMany({
      where: { id: { in: invoiceIds.slice(i, i + 100) } },
      select: { id: true, snapshot: true },
    });
    for (const r of rows) if (r.snapshot && r.snapshot.version === 1) out.add(r.id);
  }
  return out;
}

/** Sets `invoiceFrozen` on candidates that are offloaded AND have an invoice (all others do not need the check). */
export async function markFrozen<T extends { offloadedAt?: unknown; invoiceId?: string | null; invoiceFrozen?: boolean }>(prisma: any, cands: T[]): Promise<T[]> {
  const need = cands.filter((c) => c.offloadedAt && c.invoiceId).map((c) => c.invoiceId as string);
  if (!need.length) return cands;
  const frozen = await frozenInvoiceIds(prisma, need);
  for (const c of cands) if (c.offloadedAt && c.invoiceId) c.invoiceFrozen = frozen.has(c.invoiceId);
  return cands;
}
