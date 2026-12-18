import type { OrderImportAdapter } from './order-import.adapter';
import { genericCsvAdapter } from './generic-csv.adapter';

// The ONLY registered adapter is Bikubuy's own generic template. Marketplace adapters are intentionally
// absent: each one needs a real sample export first (see order-import.adapter.ts). To add one, create its
// adapter file and append it here - nothing else in the import module changes.
export const ORDER_IMPORT_ADAPTERS: readonly OrderImportAdapter[] = [genericCsvAdapter];

export function getOrderImportAdapter(key: string): OrderImportAdapter | undefined {
  return ORDER_IMPORT_ADAPTERS.find((a) => a.key === key);
}
