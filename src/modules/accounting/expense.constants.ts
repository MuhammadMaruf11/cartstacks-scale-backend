// Closed lists validated on the server (the DB columns are plain strings so a
// category can be added later without a migration — add it here and in the UI).
export const EXPENSE_CATEGORIES = [
  'STOCK_PURCHASE',
  'DELIVERY_COURIER',
  'PACKAGING',
  'MARKETING',
  'SALARY',
  'RENT_UTILITIES',
  'SOFTWARE_SERVICES',
  'TAX_FEES',
  'REPAIR_MAINTENANCE',
  'OTHER',
] as const;

export const EXPENSE_METHODS = ['CASH', 'BANK', 'BKASH', 'NAGAD', 'ROCKET', 'CARD', 'OTHER'] as const;

export const MAX_EXPENSE_AMOUNT = 100_000_000;
export const EXPORT_ROW_CAP = 50_000;
export const EXPORT_BATCH = 1_000;
