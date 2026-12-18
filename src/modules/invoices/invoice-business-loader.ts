import type { InvoiceSeller } from '../../config/seller.config';
import { BASIC_INFORMATION_SETTING_KEY, INVOICE_BUSINESS_SETTING_KEY, resolveInvoiceBusiness, type InvoiceBusiness } from './invoice-business.util';

/**
 * 12CF-Final: the ONE way the current business identity is read (site_settings `invoice_business`, then the env seller block, then
 * Basic Information). Used by InvoicesService.resolveBusiness() (legacy invoices, previews of legacy invoices) and by BOTH invoice
 * issuance paths (InvoicesService.issueForOrderDetailed and the order-confirmation transaction in OrdersService) to freeze the identity
 * into the new invoice's snapshot. `client` is a PrismaService OR a transaction client. Never throws: a failed read falls back to the env block.
 */
export async function loadInvoiceBusiness(
  client: any,
  envSeller: InvoiceSeller,
  opts: { nameIsSet?: boolean; warn?: (message: string) => void } = {},
): Promise<InvoiceBusiness> {
  let stored: unknown = null;
  let basic: unknown = null;
  try {
    const rows: Array<{ key: string; value: unknown }> =
      (await client?.siteSetting?.findMany({
        where: { key: { in: [INVOICE_BUSINESS_SETTING_KEY, BASIC_INFORMATION_SETTING_KEY] } },
        select: { key: true, value: true },
      })) ?? [];
    stored = rows.find((r) => r.key === INVOICE_BUSINESS_SETTING_KEY)?.value ?? null;
    basic = rows.find((r) => r.key === BASIC_INFORMATION_SETTING_KEY)?.value ?? null;
  } catch (err) {
    opts.warn?.(`Invoice business settings could not be read; using the environment seller block (${(err as Error).message})`);
  }
  return resolveInvoiceBusiness({ stored, basic, env: { ...envSeller, nameIsSet: opts.nameIsSet ?? !!process.env.INVOICE_SELLER_NAME?.trim() } });
}
