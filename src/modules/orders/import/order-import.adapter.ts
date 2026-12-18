// SOURCE ADAPTER CONTRACT for third-party order import.
//
// An adapter owns EVERYTHING source-specific: which columns the export has, how a row's text becomes a
// normalised order, and how the source's own status/payment words are carried over. The import service
// knows nothing about any marketplace; it only consumes NormalizedImportOrder.
//
// RULES (Phase 09):
//  - No marketplace adapter may be added without a real sample export from that marketplace.
//  - An adapter must never infer Bikubuy business state. External status / payment words are carried as
//    plain text (externalStatus / externalPaymentStatus); they are never mapped onto Bikubuy statuses or
//    payment records.
//  - Adding XLSX later = a new file reader that yields the same `Record<string,string>[]` rows; adapters
//    and the service do not change.

export interface NormalizedImportLine {
  // Matched against ProductVariation.sku by the service (Bikubuy's own identifier).
  sku: string;
  quantity: number;
  // Unit price AS PROVIDED BY THE SOURCE. It is stored on the order line as-is (never re-priced).
  unitPrice: number;
}

export interface NormalizedImportOrder {
  externalOrderId: string;
  customerName: string;
  customerPhone: string;
  customerEmail: string | null;
  shippingAddress: string;
  lines: NormalizedImportLine[];
  // Totals exactly as provided by the source; the service stores them without recomputing.
  subtotal: number;
  discountAmount: number;
  deliveryCharge: number;
  total: number;
  externalStatus: string | null;
  externalPaymentStatus: string | null;
  orderedAt: string | null; // ISO string, informational
}

export type AdapterMapResult =
  | { ok: true; order: NormalizedImportOrder }
  | { ok: false; errors: string[] };

export interface OrderImportAdapter {
  /** Stable identifier stored on the batch (`adapter`). */
  readonly key: string;
  readonly label: string;
  readonly description: string;
  /** Header names (lower-case) that must be present in the file. */
  readonly requiredColumns: readonly string[];
  readonly optionalColumns: readonly string[];
  /** True when the uploader must name the source (generic template). A marketplace adapter fixes its own. */
  readonly requiresSourceName: boolean;
  /** Source name used when requiresSourceName is false. */
  readonly fixedSourceName?: string;
  /** Pure function: one raw CSV row (header -> text) to a normalised order or row-level errors. */
  mapRow(raw: Record<string, string>): AdapterMapResult;
}
