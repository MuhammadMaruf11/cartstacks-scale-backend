// SINGLE shared source for the seller block: invoice PDF, the admin invoice
// print view and the storefront footer all read it (see getSeller()). Everything
// comes from environment variables so legal / contact details are never edited
// in code and are never guessed:
//
//   INVOICE_SELLER_NAME     default "Store" when no merchant name is configured
//   INVOICE_SELLER_ADDRESS  address lines separated by "|" (max 3 are printed)
//   INVOICE_SELLER_PHONE    printed as "Mobile: …"
//   INVOICE_SELLER_EMAIL    printed as "Email: …"
//
// There are deliberately NO fallbacks for address / phone / email: a line whose
// variable is unset is simply not printed, and InvoicesService logs a startup
// warning listing what is missing. The owner must supply the real details.
export const DEFAULT_SELLER_NAME = 'Store';

export interface InvoiceSeller {
  name: string;
  addressLines: string[];
  phone: string | null;
  email: string | null;
}

export function resolveInvoiceSeller(
  env: Record<string, string | undefined> = process.env,
): InvoiceSeller {
  const clean = (v: string | undefined) => v?.trim() || undefined;
  return {
    name: clean(env.INVOICE_SELLER_NAME) ?? DEFAULT_SELLER_NAME,
    addressLines: (clean(env.INVOICE_SELLER_ADDRESS) ?? '')
      .split('|')
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 3), // the PDF header only has room for three address lines
    phone: clean(env.INVOICE_SELLER_PHONE) ?? null,
    email: clean(env.INVOICE_SELLER_EMAIL) ?? null,
  };
}

/** Names of the seller fields that are not configured (for a startup warning). */
export function missingSellerFields(seller: InvoiceSeller): string[] {
  return [
    ...(seller.addressLines.length ? [] : ['INVOICE_SELLER_ADDRESS']),
    ...(seller.phone ? [] : ['INVOICE_SELLER_PHONE']),
    ...(seller.email ? [] : ['INVOICE_SELLER_EMAIL']),
  ];
}

let cached: InvoiceSeller | undefined;
/** Seller block resolved once from process.env and shared by every consumer. */
export function getSeller(): InvoiceSeller {
  return (cached ??= resolveInvoiceSeller());
}
