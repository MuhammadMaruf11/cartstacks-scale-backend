// PHASE 11B / 12A — pure helpers for the product CSV import & export (no database, no Nest).
//
// ONE column registry (PRODUCT_CSV_COLUMNS) drives the template, the exported header, the field guide, the accepted
// column list and the sample. Nothing else hard-codes a column list, so the documentation cannot drift from the code.

// ---------------------------------------------------------------------------------------------------------------------
// Limits (documented in the field guide; the file size / row limits are enforced server-side on every upload)
// ---------------------------------------------------------------------------------------------------------------------
const envInt = (name: string, fallback: number, min: number, max: number): number => {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
};

export const IMPORT_MAX_BYTES = 5 * 1024 * 1024;
/** Maximum CSV data lines per file. Override with PRODUCT_IMPORT_MAX_ROWS (1-5000). */
export const IMPORT_MAX_LINES = envInt('PRODUCT_IMPORT_MAX_ROWS', 500, 1, 5000);
/** Products written between two progress/heartbeat flushes. Override with PRODUCT_IMPORT_BATCH_SIZE (1-200). */
export const IMPORT_BATCH_SIZE = envInt('PRODUCT_IMPORT_BATCH_SIZE', 25, 1, 200);
export const IMPORT_MAX_COLUMNS = 60;
export const IMPORT_MAX_CELL_CHARS = 200_000;
/** Most products one export may contain. Override with PRODUCT_EXPORT_MAX_PRODUCTS (1-20000). */
export const EXPORT_MAX_PRODUCTS = envInt('PRODUCT_EXPORT_MAX_PRODUCTS', 5000, 1, 20000);
export const EXPORT_MAX_SELECTED_IDS = 1000;

/** An explicit "clear this field" marker. A BLANK cell (or an omitted column) always means "leave as it is". */
export const CLEAR_TOKEN = '[clear]';

// ---------------------------------------------------------------------------------------------------------------------
// Column registry
// ---------------------------------------------------------------------------------------------------------------------
export type ColumnLevel = 'product' | 'variation' | 'system';
export type ColumnRequired = 'always' | 'create' | 'no';

export interface CsvColumn {
  name: string;
  level: ColumnLevel;
  /** always = needed on every row; create = needed when the row creates a product / variation; no = optional */
  required: ColumnRequired;
  type: string;
  description: string;
  accepted: string;
  example: string;
  /** may be emptied with [clear] */
  clearable: boolean;
}

const col = (
  name: string, level: ColumnLevel, required: ColumnRequired, type: string, description: string, accepted: string,
  example: string, clearable = false,
): CsvColumn => ({ name, level, required, type, description, accepted, example, clearable });

export const PRODUCT_CSV_COLUMNS: readonly CsvColumn[] = [
  col('productId', 'system', 'no', 'id',
    'The product’s stable system id (from an export). When present the row UPDATES that exact product — it never creates one, and an unknown id is an error. Never written.',
    'An id copied from an export', ''),
  col('productSku', 'product', 'no', 'text (max 255)',
    'Parent SKU. Matches an existing product (spaces and letter case are ignored) → UPDATE; an unknown SKU → CREATE. Rows sharing a SKU are variations of one product. A SKU cannot be changed by CSV.',
    'Letters, numbers, dashes. Must differ from every variationSku', 'HLM-AERO-001'),
  col('name', 'product', 'create', 'text (max 255)',
    'Product name. Required when a product is created; optional when updating.', 'Any text', 'Aero Street Helmet'),
  col('variationId', 'system', 'no', 'id',
    'The variation’s stable system id (from an export). Updates exactly that variation of the product. Never written.',
    'An id copied from an export', ''),
  col('variationSku', 'variation', 'no', 'text (max 255)',
    'Unique SKU of this variation. Matches an existing variation of the same product → UPDATE; unknown → a new variation is added. Unique across all products and different from every productSku.',
    'Letters, numbers, dashes', 'HLM-AERO-BLK-M'),
  col('variationAttributes', 'variation', 'no', 'Name=Value pairs',
    'The variation’s value for each variation attribute (e.g. Color, Size) as Name=Value pairs separated by ; . Every variation of a product must set the same attributes. Names and values must already exist in Attributes. The values of an existing variation cannot be changed by CSV.',
    'Color=Black; Size=M', 'Color=Black; Size=M'),
  col('price', 'variation', 'create', 'money',
    'Regular price of the variation. Required for every new variation; optional when updating.',
    'A whole number ≥ 0, no decimals (no currency symbol, no thousands separator)', '4500'),
  col('salePrice', 'variation', 'no', 'money', 'Sale price. Must be greater than 0.', 'Whole number (no decimals), or [clear]', '3990', true),
  col('discountType', 'variation', 'no', 'enum', 'How discountValue is applied.', 'NONE, PERCENTAGE or FLAT', 'NONE'),
  col('discountValue', 'variation', 'no', 'money', 'Discount amount (a percentage up to 100 when discountType is PERCENTAGE).', 'Number ≥ 0', '0'),
  col('purchasePrice', 'variation', 'no', 'money',
    'Cost price. Sensitive: exported only to users who may manage prices.', 'Whole number (no decimals), or [clear]', '3000', true),
  col('weight', 'variation', 'no', 'decimal', 'Weight (used for delivery charge bands).', 'A number greater than 0, or [clear]', '1.35', true),
  col('categoryId', 'product', 'no', 'id', 'Category id. Takes priority over categoryName / categorySlug.', 'An existing category id, or [clear]', '', true),
  col('categoryName', 'product', 'no', 'text', 'Category name — must match exactly one category.', 'An existing category name, or [clear]', 'Helmets', true),
  col('categorySlug', 'product', 'no', 'text', 'Category slug — an alternative to categoryName.', 'An existing category slug', 'helmets', true),
  col('brandId', 'product', 'no', 'id', 'Brand id. Takes priority over brandName.', 'An existing brand id, or [clear]', '', true),
  col('brandName', 'product', 'no', 'text', 'Brand name — must match exactly one brand.', 'An existing brand name, or [clear]', 'Nike', true),
  col('sizeChartId', 'product', 'no', 'id', 'Size chart id. Takes priority over sizeChartTitle.', 'An existing size chart id, or [clear]', '', true),
  col('sizeChartTitle', 'product', 'no', 'text', 'Size chart title — must match exactly one size chart.', 'An existing size chart title, or [clear]', '', true),
  col('storeIds', 'product', 'no', 'id list', 'Shop ids the product is sold in, separated by ; or |. REPLACES the product’s shop list.', 'Existing shop ids, or [clear]', '', true),
  col('storeNames', 'product', 'no', 'text list', 'Shop names, separated by ; or |. REPLACES the product’s shop list.', 'Existing shop names, or [clear]', '', true),
  col('slug', 'product', 'no', 'text', 'URL slug. Generated from the name when blank on a new product. Must be unique.', 'Letters, numbers, dashes', 'aero-street-helmet'),
  col('shortDescription', 'product', 'no', 'text', 'Short description.', 'Any text, or [clear]', 'DOT certified lightweight riding helmet.', true),
  col('longDescription', 'product', 'no', 'text / HTML', 'Long description (HTML is sanitised exactly like the product form).', 'Any text, or [clear]', '', true),
  col('hasWarranty', 'product', 'no', 'boolean', 'Whether the product carries a warranty. Default false for a new product. Independent of warrantyMonths — set both.', 'true / false (also yes / no / 1 / 0)', 'false'),
  col('warrantyMonths', 'product', 'no', 'whole number', 'Warranty length in months.', 'A whole number of at least 1, or [clear]', '', true),
  col('thumbnailUrl', 'product', 'no', 'url',
    'Main image: an already hosted image URL (for example copied from the Media Center). Files are never uploaded by CSV.', 'A full http(s) URL, or [clear]', '', true),
  col('galleryUrls', 'product', 'no', 'url list', 'Gallery images, separated by ; or | (up to 10). REPLACES the gallery.', 'Full http(s) URLs', ''),
  col('variationImageUrl', 'variation', 'no', 'url', 'Image of this variation.', 'A full http(s) URL', ''),
  col('videoUrl', 'product', 'no', 'url', 'Product video link.', 'A full http(s) URL, or [clear]', '', true),
  col('metaTitle', 'product', 'no', 'text', 'SEO title.', 'Any text, or [clear]', '', true),
  col('metaDescription', 'product', 'no', 'text', 'SEO description.', 'Any text, or [clear]', '', true),
  col('metaImageUrl', 'product', 'no', 'url',
    'SEO / social-share image: an already hosted image URL. Files are never uploaded by CSV.', 'A full http(s) URL, or [clear]', '', true),
  col('metaTags', 'product', 'no', 'text list',
    'SEO keywords, separated by ; or | (up to 30, duplicates are dropped). REPLACES the tag list. To use a ; | or \\ inside one tag, put a backslash in front of it.',
    'Keywords, or [clear]', '', true),
  col('canonicalUrl', 'product', 'no', 'url', 'Canonical URL override (absolute address, up to 500 characters). Blank on a new product = the page’s own URL.', 'A full http(s) URL, or [clear]', '', true),
  col('specAttributes', 'product', 'no', 'Name=Value pairs',
    'The product’s specification attributes (Material, Warranty note …) as Name=Value pairs separated by ; . REPLACES the product’s specification values: an attribute that is not listed loses its value. Several options of a multi-select attribute are separated by | . Names and values must already exist in Attributes. Variation attributes are not set here (use variationAttributes). Put a backslash in front of a ; | = or \\ that belongs to a name or value.',
    'Material=Leather; Certifications=DOT|ECE; Weight=1.4 kg, or [clear] to remove all specification values', 'Material=Leather', true),
  col('isActive', 'product', 'no', 'boolean', 'Sellable. Default true for a new product.', 'true / false (also yes / no / 1 / 0)', 'true'),
  col('isPublished', 'product', 'no', 'boolean', 'Published (not a draft). Needs the publish permission. Default true for a new product.', 'true / false', 'true'),
  col('isFeatured', 'product', 'no', 'boolean', 'Featured flag. Needs the manage-flags permission. Default false.', 'true / false', 'false'),
  col('isNew', 'product', 'no', 'boolean', 'New-arrival flag. Needs the manage-flags permission. Default false.', 'true / false', 'false'),
  col('isBestSelling', 'product', 'no', 'boolean', 'Best-selling flag. Needs its own permission. Default false.', 'true / false', 'false'),
];

/** Template / export column order. `importError` is only ever written by the failed-rows download and ignored on upload. */
export const TEMPLATE_COLUMNS: readonly string[] = PRODUCT_CSV_COLUMNS.map((c) => c.name);

/** Column the export hides from users who may not manage prices. */
export const SENSITIVE_EXPORT_COLUMNS = ['purchasePrice'] as const;

/** Accepted on upload but not part of the template (aliases / retired columns rejected per row). */
export const EXTRA_ACCEPTED_COLUMNS = ['category', 'importError'] as const;
/** colorName / sizeName / unitName became dynamic attributes — rejected per row with a clear message. */
export const RETIRED_COLUMNS = ['colorName', 'sizeName', 'unitName'] as const;
/**
 * PHASE 12A: stock is owned by Inventory (stock ledger). A CSV can never change an existing quantity or create a ledger
 * movement. (ProductsService.create()/update() itself adds a ZERO-quantity inventory row for a newly created variation.)
 * The column from the old template is still recognised so an older file does not break, but its values are ignored and
 * the preview says so.
 */
export const IGNORED_COLUMNS = ['stock'] as const;

export const SUPPORTED_COLUMNS = new Set<string>([
  ...TEMPLATE_COLUMNS,
  ...EXTRA_ACCEPTED_COLUMNS,
  ...RETIRED_COLUMNS,
  ...IGNORED_COLUMNS,
]);

/** Case-insensitive header lookup so "ProductSKU" / " name " still map to the canonical column. */
const CANONICAL = new Map<string, string>([...SUPPORTED_COLUMNS].map((c) => [c.toLowerCase(), c]));
export const canonicalColumn = (h: string): string => CANONICAL.get(h.trim().toLowerCase()) ?? h.trim();

/** Columns that describe the PRODUCT: every CSV line of one product must agree on them. */
export const PRODUCT_LEVEL_COLUMNS: readonly string[] = [
  ...PRODUCT_CSV_COLUMNS.filter((c) => c.level === 'product').map((c) => c.name),
  'category',
];

// ---------------------------------------------------------------------------------------------------------------------
// Field guide (served as JSON by the API and rendered by the admin screen — generated from the registry)
// ---------------------------------------------------------------------------------------------------------------------
export function fieldGuide() {
  return {
    limits: {
      maxFileSizeBytes: IMPORT_MAX_BYTES,
      maxFileSizeLabel: `${IMPORT_MAX_BYTES / 1024 / 1024} MB`,
      maxRows: IMPORT_MAX_LINES,
      maxColumns: IMPORT_MAX_COLUMNS,
      batchSize: IMPORT_BATCH_SIZE,
      maxExportProducts: EXPORT_MAX_PRODUCTS,
      encoding: 'UTF-8 (a BOM is fine). In Excel choose “CSV UTF-8”.',
      delimiter: 'comma',
    },
    columns: PRODUCT_CSV_COLUMNS.map((c) => ({ ...c })),
    rules: {
      matching: [
        'productId (from an export) is the most reliable match: the row updates that exact product and never creates one.',
        'Otherwise productSku matches an existing product (spaces and letter case are ignored): found → UPDATE, not found → CREATE.',
        'A variation is matched by variationId, otherwise by variationSku (it must belong to the same product). An unknown variationSku adds a new variation.',
        'A product with no productSku and no productId is always created as a new product — add a productSku to make a file safe to import twice.',
        'Several lines with the same productSku (or productId) are the variations of ONE product; their product-level columns must agree.',
        'Parent SKUs and variation SKUs share one namespace: the same value can never be used twice, even across products.',
      ],
      blankCells: [
        'A blank cell or a missing column keeps the current value. Nothing is ever erased by accident.',
        `To empty a field, type ${CLEAR_TOKEN} (only for the columns marked clearable).`,
        'On a new product a blank optional cell simply uses the default.',
        'Variations that are not in the file are never changed or removed. Products are never deleted by CSV.',
      ],
      stock: [
        'Stock is managed in Inventory, not here. A “stock” column is ignored and the preview says so.',
        'An import never changes an existing inventory quantity and never creates a stock-ledger movement.',
        'When an import creates a new variation, the normal product save also creates that variation’s inventory row with a quantity of 0 (still no ledger movement). Set the real quantity in Inventory afterwards.',
      ],
      specifications: [
        'specAttributes holds the product’s specification attributes as Name=Value pairs separated by ; (Material=Leather; Certifications=DOT|ECE). Use | between the options of a multi-select attribute.',
        'The column REPLACES the product’s specification values: an attribute that is not listed loses its value. Leave the cell blank to keep them all, or type [clear] to remove them all.',
        'A measurement is written “1.4 kg”, a range “10..20”, a checkbox true / false, a date YYYY-MM-DD. Put a backslash in front of a ; | = or \\ that is part of a name or value.',
        'Variation attributes (Color, Size …) are set only in variationAttributes.',
      ],
      safety: [
        'Cells that start with = + - @ are written with a leading apostrophe in exports so Excel treats them as text; the apostrophe is removed again on import.',
        'Images are hosted URLs only; nothing is uploaded or downloaded by CSV.',
        'Orders, payments and accounting records are never touched.',
      ],
    },
    examples: {
      simple: 'name,productSku,variationSku,price,salePrice,categoryName\nAero Street Helmet,HLM-AERO-001,HLM-AERO-001-1,4500,3990,Helmets',
      withVariations:
        'name,productSku,variationSku,variationAttributes,price\nAero Street Helmet,HLM-AERO-001,HLM-AERO-BLK,Color=Black,4500\nAero Street Helmet,HLM-AERO-001,HLM-AERO-RED,Color=Red,4500',
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// CSV writing
// ---------------------------------------------------------------------------------------------------------------------

/**
 * A spreadsheet would run a cell that starts with = + - @ (or a tab / carriage return) as a formula. Genuine numbers are
 * left alone. A leading apostrophe makes Excel treat the cell as text; readCell() removes it again on import.
 */
export function guardFormula(value: string): string {
  if (/^[=+\-@\t\r]/.test(value) && !/^[+-]?\d+(\.\d+)?$/.test(value)) return `'${value}`;
  return value;
}
const GUARDED = /^'([=+\-@\t\r])/;

export function csvCell(value: unknown): string {
  const s = value === undefined || value === null ? '' : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** One CSV record (no line break) — also used to build the export in chunks. */
export function csvRow(header: readonly string[], r: Record<string, unknown>, guard = false): string {
  return header.map((h) => csvCell(guard ? guardFormula(String(r[h] ?? '')) : r[h])).join(',');
}

export function toCsv(header: readonly string[], rows: Record<string, unknown>[], guard = false): string {
  const lines = [header.map(csvCell).join(',')];
  for (const r of rows) lines.push(csvRow(header, r, guard));
  // UTF-8 BOM so Excel opens non-ASCII text correctly; CRLF like Excel.
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

export const templateCsv = () => toCsv(TEMPLATE_COLUMNS, []);
export const sampleCsv = (rows: Record<string, string>[]) => toCsv(TEMPLATE_COLUMNS, rows);

// ---------------------------------------------------------------------------------------------------------------------
// Sample rows — built from what really exists in the catalogue so the sample passes the real import pipeline.
// ---------------------------------------------------------------------------------------------------------------------
export interface SampleContext {
  category?: { id: string; name: string } | null;
  brand?: { id: string; name: string } | null;
  /** an active VARIATION attribute with at least two active options (option labels) */
  variationAttribute?: { name: string; options: string[] } | null;
  /** returns true when the SKU is already used anywhere (products or variations) */
  skuTaken: (sku: string) => boolean;
}

export function buildSampleRows(ctx: SampleContext): Record<string, string>[] {
  const free = (t: string) => ![t, `${t}-A`, `${t}-B`, `${t}-1`].some((s) => ctx.skuTaken(s));
  const pick = (from: number): number => {
    let n = from;
    while (n < 10_000 && !free(`SMP-${String(n).padStart(3, '0')}`)) n++;
    return n;
  };
  const a = pick(1);
  const b = pick(a + 1);
  const simple = `SMP-${String(a).padStart(3, '0')}`;
  const multi = `SMP-${String(b).padStart(3, '0')}`;
  const placement: Record<string, string> = {};
  if (ctx.category) placement.categoryName = ctx.category.name;
  if (ctx.brand) placement.brandName = ctx.brand.name;
  const url = 'https://res.cloudinary.com/demo/image/upload/sample.jpg';
  const attr = ctx.variationAttribute;
  return [
    {
      name: 'Sample Rain Jacket', productSku: simple, variationSku: `${simple}-1`, price: '2500', salePrice: '2200',
      weight: '0.8', shortDescription: 'Simple product with one variation.', thumbnailUrl: url, isActive: 'true', hasWarranty: 'true',
      warrantyMonths: '12', metaTags: 'rain; jacket', ...placement,
    },
    {
      name: 'Sample Riding Gloves', productSku: multi, variationSku: `${multi}-A`, price: '1850', salePrice: '1650', weight: '0.25',
      shortDescription: 'Product with two variations.', thumbnailUrl: url, isActive: 'true', ...placement,
      ...(attr ? { variationAttributes: `${attr.name}=${attr.options[0]}` } : {}),
    },
    {
      name: 'Sample Riding Gloves', productSku: multi, variationSku: `${multi}-B`, price: '1950', weight: '0.25', ...placement,
      ...(attr ? { variationAttributes: `${attr.name}=${attr.options[1]}` } : {}),
    },
  ];
}

// ---------------------------------------------------------------------------------------------------------------------
// Upload validation + strict CSV parsing
// ---------------------------------------------------------------------------------------------------------------------
export class CsvInputError extends Error {
  readonly code: string;
  constructor(message: string, code = 'INVALID_CSV') {
    super(message);
    this.code = code;
  }
}

const OK_MIME = new Set([
  '', 'text/csv', 'application/csv', 'text/plain', 'application/vnd.ms-excel', 'text/x-csv',
  'application/x-csv', 'text/comma-separated-values', 'application/octet-stream',
]);

/** File name / type / size checks. The name is only inspected, never used as a path. */
export function assertCsvUpload(file: { buffer?: Buffer; originalname?: string; mimetype?: string } | undefined): Buffer {
  if (!file?.buffer) throw new CsvInputError('No file uploaded — expected a CSV file under the "file" field.', 'NO_FILE');
  if (file.buffer.length === 0) throw new CsvInputError('The uploaded file is empty.', 'EMPTY');
  if (file.buffer.length > IMPORT_MAX_BYTES) {
    throw new CsvInputError(`The file is larger than ${IMPORT_MAX_BYTES / 1024 / 1024} MB. Split it into smaller files.`, 'TOO_LARGE');
  }
  const name = String(file.originalname ?? '');
  if (name && !/\.csv$/i.test(name)) throw new CsvInputError('Only .csv files are accepted. In Excel use “Save as → CSV UTF-8”.', 'BAD_TYPE');
  const mime = String(file.mimetype ?? '').toLowerCase().split(';')[0].trim();
  if (!OK_MIME.has(mime)) throw new CsvInputError(`The file type "${mime}" is not a CSV file.`, 'BAD_TYPE');
  return file.buffer;
}

/** A display-safe file name: no path, no control characters, bounded. Never used on the file system. */
export function safeFileName(raw: unknown, fallback = 'products.csv'): string {
  const base = String(raw ?? '').split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const clean = base.replace(/[\u0000-\u001f\u007f<>:"|?*]+/g, '_').trim().slice(0, 200);
  return clean || fallback;
}

export interface ParsedCsv {
  header: string[];
  /** `line` is the spreadsheet row number (header = 1); blank lines count, a quoted multi-line value is one row. */
  records: { line: number; cells: Record<string, string> }[];
}

export interface ParseLimits {
  maxRows?: number;
  maxColumns?: number;
  maxCellChars?: number;
  /** PHASE 12B: lets another CSV importer (newsletter subscribers) reuse this parser with its OWN column names. Default = product columns. */
  canonicalize?: (header: string) => string;
}

/**
 * Strict RFC 4180 parser: UTF-8 only (BOM tolerated), comma delimiter, quoted fields with "" escapes and embedded line
 * breaks. It stops as soon as a limit is exceeded, so an oversized file is never fully expanded in memory.
 */
export function parseCsvBuffer(buffer: Buffer, limits: ParseLimits = {}): ParsedCsv {
  const maxRows = limits.maxRows ?? IMPORT_MAX_LINES;
  const maxColumns = limits.maxColumns ?? IMPORT_MAX_COLUMNS;
  const maxCell = limits.maxCellChars ?? IMPORT_MAX_CELL_CHARS;

  if (buffer.length >= 2 && ((buffer[0] === 0xff && buffer[1] === 0xfe) || (buffer[0] === 0xfe && buffer[1] === 0xff))) {
    throw new CsvInputError('The file is saved as UTF-16. Save it as “CSV UTF-8” and upload again.', 'ENCODING');
  }
  if (buffer.includes(0x00)) {
    throw new CsvInputError('This does not look like a CSV text file (it contains binary data). Excel .xlsx files are not supported — save as “CSV UTF-8”.', 'BINARY');
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    throw new CsvInputError('The file is not valid UTF-8 text. In Excel choose “Save as → CSV UTF-8 (Comma delimited)”.', 'ENCODING');
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);

  const records: string[][] = [];
  const lineNos: number[] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let wasQuoted = false;
  let afterClose = false;
  let recordNo = 1; // spreadsheet row of the record being read (header = 1)

  const endField = () => {
    if (field.length > maxCell) throw new CsvInputError(`Row ${recordNo} has a cell longer than ${maxCell} characters.`, 'CELL_TOO_LARGE');
    row.push(field.trim());
    field = '';
    wasQuoted = false;
    afterClose = false;
    if (row.length > maxColumns) throw new CsvInputError(`The file has more than ${maxColumns} columns.`, 'TOO_MANY_COLUMNS');
  };
  const endRecord = () => {
    endField();
    if (!(row.length === 1 && row[0] === '')) {
      records.push(row);
      lineNos.push(recordNo);
      if (records.length - 1 > maxRows) {
        throw new CsvInputError(`This file has more than ${maxRows} data rows — split it into files of ${maxRows} rows or fewer.`, 'TOO_MANY_ROWS');
      }
    }
    row = [];
    recordNo++;
  };

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
          afterClose = true;
        }
      } else field += c;
      continue;
    }
    if (afterClose && c !== ',' && c !== '\n' && c !== '\r') {
      throw new CsvInputError(`Row ${recordNo}: unexpected text after a closing quote. Check the quotes in that row.`, 'MALFORMED');
    }
    if (c === '"' && field === '' && !wasQuoted) {
      inQuotes = true;
      wasQuoted = true;
    } else if (c === ',') endField();
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      endRecord();
    } else field += c;
  }
  if (inQuotes) throw new CsvInputError(`Row ${recordNo}: a quoted value is never closed (missing closing quote).`, 'MALFORMED');
  if (field !== '' || row.length > 0) endRecord();

  if (records.length === 0) throw new CsvInputError('The uploaded file is empty.', 'EMPTY');
  const rawHeader = records[0];
  if (rawHeader.length === 1 && rawHeader[0].includes(';')) {
    throw new CsvInputError('The columns are separated by semicolons. Save the file as “CSV UTF-8 (Comma delimited)”.', 'DELIMITER');
  }
  const header = rawHeader.map(limits.canonicalize ?? canonicalColumn);
  const seen = new Map<string, number>();
  header.forEach((h, idx) => {
    if (!h) return;
    const k = h.toLowerCase();
    if (seen.has(k)) throw new CsvInputError(`The column "${h}" appears twice in the header (columns ${seen.get(k)! + 1} and ${idx + 1}).`, 'DUPLICATE_HEADER');
    seen.set(k, idx);
  });

  const out: ParsedCsv['records'] = [];
  for (let k = 1; k < records.length; k++) {
    const r = records[k];
    const line = lineNos[k];
    if (r.length !== header.length) {
      throw new CsvInputError(
        `Row ${line} has ${r.length} value${r.length === 1 ? '' : 's'} but the header has ${header.length} column${header.length === 1 ? '' : 's'}. Check for a missing or extra comma, or an unquoted comma inside a value.`,
        'MALFORMED',
      );
    }
    const cells: Record<string, string> = {};
    header.forEach((h, idx) => {
      if (!h) {
        if (r[idx] !== '') throw new CsvInputError(`Row ${line} has a value in column ${idx + 1}, which has no header name.`, 'MALFORMED');
        return;
      }
      cells[h] = r[idx];
    });
    out.push({ line, cells });
  }
  return { header: header.filter(Boolean), records: out };
}

// ---------------------------------------------------------------------------------------------------------------------
// Cell parsing
// ---------------------------------------------------------------------------------------------------------------------

/** blank => undefined (leave as is), CLEAR_TOKEN => null (clear), anything else => the trimmed text. */
export type Cell = string | null | undefined;
export function readCell(raw: unknown): Cell {
  if (raw === undefined || raw === null) return undefined;
  let s = String(raw).trim();
  if (s === '') return undefined;
  if (s.toLowerCase() === CLEAR_TOKEN) return null;
  if (GUARDED.test(s)) s = s.slice(1); // undo the export's formula guard
  return s;
}

export function parseBool(raw: string): boolean | undefined {
  const s = raw.trim().toLowerCase();
  if (['true', '1', 'yes'].includes(s)) return true;
  if (['false', '0', 'no'].includes(s)) return false;
  return undefined;
}

export const splitList = (raw?: string | null): string[] =>
  (raw ?? '').split(/[;|]/).map((t) => t.trim()).filter(Boolean);

// ---- escape-aware lists (metaTags, specAttributes): lossless for any text, so export -> import never alters a value ----
/** Puts a backslash in front of \ ; | = so the text survives being joined into a list cell. */
export const escapeListItem = (raw: string): string => raw.replace(/[\\;|=]/g, (c) => `\\${c}`);

/** Splits on UNESCAPED separators and removes the escape backslashes. Empty pieces are dropped. */
export function splitEscaped(raw: string | null | undefined, separators: string): string[] {
  const out: string[] = [];
  let cur = '';
  const s = raw ?? '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && i + 1 < s.length && /[\\;|=]/.test(s[i + 1])) {
      cur += s[i + 1];
      i++;
    } else if (separators.includes(c)) {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  out.push(cur);
  return out.map((t) => t.trim()).filter(Boolean);
}

/** Index of the first UNESCAPED "=" (or -1). */
function firstUnescapedEquals(s: string): number {
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\') i++;
    else if (s[i] === '=') return i;
  }
  return -1;
}

/** "Material=Leather; Certs=DOT|ECE" -> [{ name, values: ['Leather'] }, ...]; every piece is unescaped. */
export function parseSpecPairs(raw: string): { pairs: { name: string; values: string[] }[]; errors: string[] } {
  const pairs: { name: string; values: string[] }[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  // split the pairs on unescaped ";" but keep each piece escaped until the "=" is located
  const pieces: string[] = [];
  let cur = '';
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === '\\' && i + 1 < raw.length) {
      cur += c + raw[i + 1];
      i++;
    } else if (c === ';') {
      pieces.push(cur);
      cur = '';
    } else cur += c;
  }
  pieces.push(cur);
  for (const piece of pieces.map((t) => t.trim()).filter(Boolean)) {
    const eq = firstUnescapedEquals(piece);
    const name = eq > 0 ? splitEscaped(piece.slice(0, eq), '').join('') : '';
    const valuePart = eq > 0 ? piece.slice(eq + 1) : '';
    const values = splitEscaped(valuePart, '|');
    if (!name || values.length === 0) {
      errors.push(`"specAttributes" entry "${piece}" must look like Name=Value`);
      continue;
    }
    const k = name.toLowerCase();
    if (seen.has(k)) {
      errors.push(`"specAttributes" sets "${name}" twice`);
      continue;
    }
    seen.add(k);
    pairs.push({ name, values });
  }
  return { pairs, errors };
}

/** Strict, finite, non-negative number (no "1e3", no "12abc"). */
export function parseMoney(raw: string): number | undefined {
  if (!/^\d+(\.\d{1,2})?$/.test(raw.trim())) return undefined;
  return Number(raw.trim());
}
export { parseWholePrice } from '../../../common/utils/integer-price.util';
export function parseDecimal(raw: string): number | undefined {
  if (!/^\d+(\.\d+)?$/.test(raw.trim())) return undefined;
  const n = Number(raw.trim());
  return Number.isFinite(n) ? n : undefined;
}
export function parseCount(raw: string): number | undefined {
  if (!/^\d+$/.test(raw.trim())) return undefined;
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) && n <= 2_000_000_000 ? n : undefined;
}
export function isHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/** "Color=Black; Size=M" → [{ name, value }]; reports malformed pairs and duplicates. */
export function parseAttributePairs(raw: string): { pairs: { name: string; value: string }[]; errors: string[] } {
  const pairs: { name: string; value: string }[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const part of splitList(raw)) {
    const eq = part.indexOf('=');
    const name = eq > 0 ? part.slice(0, eq).trim() : '';
    const value = eq > 0 ? part.slice(eq + 1).trim() : '';
    if (!name || !value) {
      errors.push(`"variationAttributes" entry "${part}" must look like Name=Value`);
      continue;
    }
    const k = name.toLowerCase();
    if (seen.has(k)) {
      errors.push(`"variationAttributes" sets "${name}" twice`);
      continue;
    }
    seen.add(k);
    pairs.push({ name, value });
  }
  return { pairs, errors };
}
