// PHASE 08C offline harness ONLY: stands in for the Nest-heavy order-import services. The numbers are checked against the real
// source files by the 08C spec ("harness constants match the real services").
export const IMPORT_PERMISSION = 'orders.import';
export const IMPORT_ROWS_PER_CALL = 200;
export const IMPORT_LOCK_LEASE_MS = 5 * 60 * 1000;
export const IMPORT_RETENTION_COMPLETED_DAYS = 90;
export const IMPORT_RETENTION_PREVIEW_DAYS = 30;
