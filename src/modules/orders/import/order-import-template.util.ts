import { GENERIC_OPTIONAL, GENERIC_REQUIRED } from './generic-csv.adapter';

// PHASE 11DC - downloadable CSV template and sample for the Bikubuy generic order import ("generic-v1").
//
// PURE: builds text only. It reads nothing, writes nothing and never touches orders; the controller just sends it.
//
// The file layout is the one genericCsvAdapter already accepts, so a file made from these downloads is valid input for
// the existing preview step. Fields the order model has but this importer does not read (payment method, delivery zone,
// coupon, separate variation columns, ...) are deliberately NOT columns: they would be silently ignored on import.
//   - variation -> the SKU in `items` (SKU is matched to ProductVariation.sku)
//   - source / marketplace name -> typed in the upload form ("Source name"), not a column
//   - payment / delivery progress -> external_status / external_payment_status (free text, kept for audit only)

export const ORDER_IMPORT_ADAPTER_KEY = 'generic-v1';
export const ORDER_IMPORT_TEMPLATE_FILE = 'cartstacks-scale-orders-template.csv';
export const ORDER_IMPORT_SAMPLE_FILE = 'cartstacks-scale-orders-sample.csv';

// One order per row, in the order a person fills them in. Must be exactly GENERIC_REQUIRED + GENERIC_OPTIONAL
// (checked by the spec), so the template can never drift from the adapter.
export const ORDER_IMPORT_TEMPLATE_COLUMNS = [
  'external_order_id',
  'ordered_at',
  'customer_name',
  'customer_phone',
  'customer_email',
  'shipping_address',
  'items',
  'subtotal',
  'discount_amount',
  'delivery_charge',
  'total',
  'external_status',
  'external_payment_status',
] as const;

export type OrderImportTemplateColumn = (typeof ORDER_IMPORT_TEMPLATE_COLUMNS)[number];
export type OrderImportSampleRow = Record<OrderImportTemplateColumn, string>;

// Fictional data. The SKUs are examples: at preview time a SKU that does not exist in your catalogue is reported on its
// row, so replace them with real variation SKUs before importing. Phones have no leading "+" on purpose: a leading
// + / - / = / @ would be read as a formula by spreadsheets.
export const ORDER_IMPORT_SAMPLE_ROWS: readonly OrderImportSampleRow[] = [
  {
    // two SKUs, discount and delivery charge; total = 1200 - 100 + 60
    external_order_id: 'DRZ-100245',
    ordered_at: '2026-11-10T14:30:00+06:00',
    customer_name: 'Rahim Uddin',
    customer_phone: '01712345678',
    customer_email: 'rahim@example.com',
    shipping_address: 'House 12, Road 5, Dhanmondi, Dhaka 1209',
    items: 'TS-RED-M*2*450|CAP-01*1*300',
    subtotal: '1200',
    discount_amount: '100',
    delivery_charge: '60',
    total: '1160',
    external_status: 'Shipped',
    external_payment_status: 'Paid',
  },
  {
    // optional cells left empty (email, discount, delivery, statuses); decimals; hyphenated phone
    external_order_id: 'DRZ-100246',
    ordered_at: '2026-11-11T09:05:00+06:00',
    customer_name: 'Nusrat Jahan',
    customer_phone: '01898-765432',
    customer_email: '',
    shipping_address: 'Flat 4B, 22 Lake Road, Sylhet',
    items: 'MUG-WHT-STD*3*199.50',
    subtotal: '598.50',
    discount_amount: '',
    delivery_charge: '',
    total: '598.50',
    external_status: '',
    external_payment_status: '',
  },
  {
    // a comma and a quote inside a quoted cell, plus Bangla text; cash on delivery order, not yet delivered
    external_order_id: 'DRZ-100247',
    ordered_at: '2026-11-12T18:45:00+06:00',
    customer_name: 'করিম হোসেন',
    customer_phone: '01611223344',
    customer_email: 'karim@example.com',
    shipping_address: 'Village: Char "Kuri", Post: Ghior, Manikganj',
    items: 'BAG-BLK-L*1*1500|WLT-BRN-01*2*350',
    subtotal: '2200',
    discount_amount: '200',
    delivery_charge: '120',
    total: '2120',
    external_status: 'Pending',
    external_payment_status: 'Cash on delivery',
  },
  {
    // address that spans two lines inside one quoted cell
    external_order_id: 'DRZ-100248',
    ordered_at: '2026-11-13T11:20:00+06:00',
    customer_name: 'Tania Akter',
    customer_phone: '01555667788',
    customer_email: 'tania@example.com',
    shipping_address: 'Apartment 7C, Green Tower\nPlot 18, Sector 3, Uttara, Dhaka',
    items: 'SHOE-BLU-42*1*2800',
    subtotal: '2800',
    discount_amount: '0',
    delivery_charge: '60',
    total: '2860',
    external_status: 'Delivered',
    external_payment_status: 'Paid',
  },
];

/** RFC 4180 cell: quoted when it contains a comma, quote, CR or LF; quotes doubled. Values here are fixed text. */
export function orderCsvCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

function toCsv(header: readonly string[], rows: readonly Record<string, string>[]): string {
  const lines = [header.map(orderCsvCell).join(',')];
  for (const r of rows) lines.push(header.map((h) => orderCsvCell(r[h] ?? '')).join(','));
  // UTF-8 BOM so Excel shows Bangla text correctly (the importer strips it); CRLF line ends.
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

/** Header row only - to be filled in. */
export function orderImportTemplateCsv(): string {
  return toCsv(ORDER_IMPORT_TEMPLATE_COLUMNS, []);
}

/** Header row plus example orders showing each supported cell shape. */
export function orderImportSampleCsv(): string {
  return toCsv(ORDER_IMPORT_TEMPLATE_COLUMNS, ORDER_IMPORT_SAMPLE_ROWS);
}

// Re-exported so the spec can prove the template and the adapter agree.
export const ORDER_IMPORT_ADAPTER_COLUMNS = [...GENERIC_REQUIRED, ...GENERIC_OPTIONAL] as readonly string[];
