// PHASE 06A — campaign CSV export. PURE (no Nest, no Prisma client): the filter definition, the column list, the CSV writer
// and the export flow live here so they can be tested without a database. CampaignService / CampaignController are thin
// wiring around it.
//
// WHAT IS EXPORTED: only fields that really exist on the Campaign model (id, name, banner, startsAt, endsAt, isActive,
// createdAt, updatedAt) plus the derived status and the attached-product count that the admin list already shows.
// The Campaign model has no "type", "audience" or "target" field, so none is exported. No customer data is read:
// the query never touches orders, order items, customers or product rows.
import { csvCell, guardFormula } from '../products/bulk-upload/product-import.util';

export const CAMPAIGN_STATUSES = ['Active', 'Upcoming', 'Expired', 'Inactive'] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

/** One export may hold at most this many campaigns; above it the export is refused (never silently truncated). */
export const CAMPAIGN_EXPORT_MAX_ROWS = 5000;
const SEARCH_MAX_CHARS = 100;

/** Same order the admin list uses (newest start first); id is the tie-breaker so the order is stable. */
export const CAMPAIGN_LIST_ORDER_BY = [{ startsAt: 'desc' as const }, { id: 'asc' as const }];

export type CampaignExportErrorCode = 'INVALID_FILTER' | 'EMPTY' | 'TOO_MANY';
export class CampaignExportError extends Error {
  readonly code: CampaignExportErrorCode;
  // (no constructor parameter properties: this file is also loaded by plain Node type-stripping in the tests)
  constructor(code: CampaignExportErrorCode, message: string) {
    super(message);
    this.name = 'CampaignExportError';
    this.code = code;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Status + filters (ONE definition, used by GET /campaigns and GET /campaigns/export)
// ---------------------------------------------------------------------------------------------------------------------

/** The campaign's status — the exact rule the admin list shows (inactive wins, then upcoming, then expired). */
export function deriveCampaignStatus(
  campaign: { isActive: boolean; startsAt: Date; endsAt: Date },
  now: Date = new Date(),
): CampaignStatus {
  if (!campaign.isActive) return 'Inactive';
  if (now < campaign.startsAt) return 'Upcoming';
  if (now > campaign.endsAt) return 'Expired';
  return 'Active';
}

export interface CampaignListFilters {
  /** case-insensitive "contains" match on the campaign name */
  search?: string;
  status?: CampaignStatus;
}

/**
 * Cleans the raw query values. Blank values (and status "all") mean "no filter". A value that is not a plain string, or a
 * status that does not exist, is REFUSED rather than ignored — an ignored filter would export more than the admin asked for.
 */
export function normalizeCampaignFilters(raw: { search?: unknown; status?: unknown } | null | undefined): CampaignListFilters {
  const out: CampaignListFilters = {};
  const search = raw?.search;
  if (search !== undefined && search !== null) {
    if (typeof search !== 'string') throw new CampaignExportError('INVALID_FILTER', 'The search filter must be a single text value.');
    const s = search.trim().slice(0, SEARCH_MAX_CHARS);
    if (s) out.search = s;
  }
  const status = raw?.status;
  if (status !== undefined && status !== null) {
    if (typeof status !== 'string') throw new CampaignExportError('INVALID_FILTER', 'The status filter must be a single value.');
    const t = status.trim();
    if (t && t.toLowerCase() !== 'all') {
      const match = CAMPAIGN_STATUSES.find((s) => s.toLowerCase() === t.toLowerCase());
      if (!match) {
        throw new CampaignExportError('INVALID_FILTER', `Unknown status "${t.slice(0, 40)}". Use one of: ${CAMPAIGN_STATUSES.join(', ')}.`);
      }
      out.status = match;
    }
  }
  return out;
}

/** Prisma `where` for the campaign list. Status is time-dependent, so `now` is passed in (and mirrors deriveCampaignStatus). */
export function buildCampaignWhere(filters: CampaignListFilters, now: Date = new Date()) {
  const where: Record<string, unknown> = {};
  if (filters.search) where.name = { contains: filters.search, mode: 'insensitive' };
  switch (filters.status) {
    case 'Inactive':
      where.isActive = false;
      break;
    case 'Upcoming':
      where.isActive = true;
      where.startsAt = { gt: now };
      break;
    case 'Expired':
      where.isActive = true;
      where.startsAt = { lte: now }; // not "upcoming" first, exactly like deriveCampaignStatus
      where.endsAt = { lt: now };
      break;
    case 'Active':
      where.isActive = true;
      where.startsAt = { lte: now };
      where.endsAt = { gte: now };
      break;
    default:
      break;
  }
  return where;
}

// ---------------------------------------------------------------------------------------------------------------------
// Columns + CSV
// ---------------------------------------------------------------------------------------------------------------------

/** The shape the export reads: a campaign row plus Prisma's relation count. Nothing else is selected. */
export interface CampaignExportRow {
  id: string;
  name: string;
  banner: string | null;
  startsAt: Date;
  endsAt: Date;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
  _count?: { products: number } | null;
}

/** Fields the export query selects — exported so the service and the tests agree on exactly what is read. */
export const CAMPAIGN_EXPORT_SELECT = {
  id: true,
  name: true,
  banner: true,
  startsAt: true,
  endsAt: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
  _count: { select: { products: true } },
} as const;

const iso = (d: Date | null | undefined): string => (d instanceof Date && !Number.isNaN(d.getTime()) ? d.toISOString() : '');

interface ExportColumn {
  header: string;
  value: (r: CampaignExportRow, now: Date) => string | number | null | undefined;
}

/** Column order of the file. Dates are ISO-8601 in UTC so they sort and parse the same in any spreadsheet / time zone. */
export const CAMPAIGN_EXPORT_COLUMNS: readonly ExportColumn[] = [
  { header: 'Campaign ID', value: (r) => r.id },
  { header: 'Campaign Name', value: (r) => r.name },
  { header: 'Status', value: (r, now) => deriveCampaignStatus(r, now) },
  { header: 'Is Active', value: (r) => (r.isActive ? 'true' : 'false') },
  { header: 'Starts At (UTC)', value: (r) => iso(r.startsAt) },
  { header: 'Ends At (UTC)', value: (r) => iso(r.endsAt) },
  { header: 'Products Count', value: (r) => r._count?.products ?? 0 },
  { header: 'Banner', value: (r) => r.banner },
  { header: 'Created At (UTC)', value: (r) => iso(r.createdAt) },
  { header: 'Updated At (UTC)', value: (r) => iso(r.updatedAt) },
];

export const CAMPAIGN_EXPORT_HEADER: readonly string[] = CAMPAIGN_EXPORT_COLUMNS.map((c) => c.header);

/**
 * One cell: stringified, formula-guarded (a name such as =HYPERLINK(...) must not run when the file is opened in Excel;
 * the same guard the product / subscriber exports use) and CSV-escaped (quotes, commas, CR / LF).
 */
const cell = (v: unknown): string => csvCell(guardFormula(v === null || v === undefined ? '' : String(v)));

/** UTF-8 BOM (so Excel reads Bangla and other non-ASCII text correctly) + header + one CRLF-terminated line per campaign. */
export function campaignsToCsv(rows: readonly CampaignExportRow[], now: Date = new Date()): string {
  const lines = [CAMPAIGN_EXPORT_HEADER.map((h) => csvCell(h)).join(',')];
  for (const r of rows) lines.push(CAMPAIGN_EXPORT_COLUMNS.map((c) => cell(c.value(r, now))).join(','));
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

export const campaignExportFileName = (now: Date = new Date()): string =>
  `cartstacks-scale-campaigns-export-${now.toISOString().slice(0, 16).replace(/[-:T]/g, '').replace(/^(\d{8})(\d{4})$/, '$1-$2')}.csv`;

// ---------------------------------------------------------------------------------------------------------------------
// Export flow
// ---------------------------------------------------------------------------------------------------------------------

/** The two read operations the export needs. CampaignService supplies them from Prisma; tests supply an in-memory fake. */
export interface CampaignExportPort {
  count(args: { where: Record<string, unknown> }): Promise<number>;
  findMany(args: {
    where: Record<string, unknown>;
    select: typeof CAMPAIGN_EXPORT_SELECT;
    orderBy: typeof CAMPAIGN_LIST_ORDER_BY;
    take: number;
  }): Promise<CampaignExportRow[]>;
}

export interface CampaignExportResult {
  fileName: string;
  csv: string;
  rows: number;
}

/**
 * Exports the campaigns matching the list filters. Read-only. Throws CampaignExportError:
 *  INVALID_FILTER — unusable search / status;  EMPTY — nothing matches (no empty file is produced);
 *  TOO_MANY — more than CAMPAIGN_EXPORT_MAX_ROWS match (narrow the filters; the file is never truncated silently).
 */
export async function runCampaignExport(
  port: CampaignExportPort,
  rawFilters: { search?: unknown; status?: unknown } | null | undefined,
  now: Date = new Date(),
): Promise<CampaignExportResult> {
  const filters = normalizeCampaignFilters(rawFilters);
  const where = buildCampaignWhere(filters, now);

  const total = await port.count({ where });
  if (total === 0) {
    throw new CampaignExportError(
      'EMPTY',
      filters.search || filters.status ? 'No campaigns match the current search / filter, so there is nothing to export.' : 'There are no campaigns to export yet.',
    );
  }
  if (total > CAMPAIGN_EXPORT_MAX_ROWS) {
    throw new CampaignExportError('TOO_MANY', `${total} campaigns match, but one export is limited to ${CAMPAIGN_EXPORT_MAX_ROWS}. Narrow the search or status filter.`);
  }

  const rows = await port.findMany({ where, select: CAMPAIGN_EXPORT_SELECT, orderBy: CAMPAIGN_LIST_ORDER_BY, take: CAMPAIGN_EXPORT_MAX_ROWS });
  if (rows.length === 0) {
    // campaigns were removed between the count and the read
    throw new CampaignExportError('EMPTY', 'No campaigns match the current search / filter, so there is nothing to export.');
  }
  return { fileName: campaignExportFileName(now), csv: campaignsToCsv(rows, now), rows: rows.length };
}
