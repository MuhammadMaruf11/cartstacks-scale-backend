// PHASE 12B — pure helpers for the newsletter SUBSCRIBER CSV export & import (no database, no Nest).
//
// ONE column registry (SUBSCRIBER_CSV_COLUMNS) drives the template, the exported header, the field guide, the accepted
// column list and the sample, so the documentation cannot drift from the code. The CSV mechanics (RFC 4180 parser,
// UTF-8/BOM handling, formula guard, upload checks) are the proven Phase 11B/12A ones from product-import.util.
//
// CONSENT SAFETY (mandatory, see the field guide): this importer can only CREATE a contact WITHOUT marketing consent
// or UPDATE its name / phone. Consent, evidence and unsubscribe state are exported for reference but are NEVER read
// back as instructions: no cell of an uploaded file can opt anybody in, out, or alter consent evidence.
import {
  CsvInputError,
  assertCsvUpload,
  csvRow,
  guardFormula,
  parseCsvBuffer,
  readCell,
  safeFileName,
  toCsv,
} from '../../products/bulk-upload/product-import.util';
import { cleanCell, normalizeEmail, normalizePhone } from '../../../common/utils/contact.util';
import { freshConsentRequired } from '../consent.policy';

export { CsvInputError, safeFileName };

// ---------------------------------------------------------------------------------------------------------------------
// Limits (documented in the field guide; enforced server-side on every upload)
// ---------------------------------------------------------------------------------------------------------------------
const envInt = (name: string, fallback: number, min: number, max: number): number => {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
};

export const CSV_MAX_BYTES = 2 * 1024 * 1024;
/** Maximum data rows per file. Override with NEWSLETTER_CSV_MAX_ROWS (1-5000). */
export const CSV_MAX_ROWS = envInt('NEWSLETTER_CSV_MAX_ROWS', 2000, 1, 5000);
export const CSV_MAX_COLUMNS = 30;
export const CSV_MAX_CELL_CHARS = 2000;
/** Rows written between two progress/heartbeat flushes. Override with NEWSLETTER_CSV_BATCH_SIZE (1-200). */
export const CSV_BATCH_SIZE = envInt('NEWSLETTER_CSV_BATCH_SIZE', 50, 1, 200);
/** Most contacts one export may contain. Override with NEWSLETTER_CSV_EXPORT_MAX (1-50000). */
export const EXPORT_MAX_ROWS = envInt('NEWSLETTER_CSV_EXPORT_MAX', 20000, 1, 50000);
export const EXPORT_MAX_SELECTED_IDS = 1000;
/** A batch that has been PROCESSING longer than this without a heartbeat is considered abandoned. */
export const LEASE_MS = 5 * 60_000;
export const NAME_MAX = 120;

/** What a contact's consent can be (mirrors the Prisma enum MarketingConsentStatus). */
export const CONSENT_STATUSES = ['NONE', 'OPTED_IN', 'WITHDRAWN'] as const;
export type ConsentStatusValue = (typeof CONSENT_STATUSES)[number];

// ---------------------------------------------------------------------------------------------------------------------
// Column registry
// ---------------------------------------------------------------------------------------------------------------------
export type ColumnKind = 'import' | 'reference';

export interface SubscriberCsvColumn {
  name: string;
  kind: ColumnKind;
  /** import columns: always = needed on every row; either = email OR phone (at least one per row); no = optional. Reference columns are never needed. */
  required: 'always' | 'either' | 'no';
  type: string;
  description: string;
  accepted: string;
  example: string;
}

const col = (
  name: string, kind: ColumnKind, required: 'always' | 'either' | 'no', type: string, description: string, accepted: string, example: string,
): SubscriberCsvColumn => ({ name, kind, required, type, description, accepted, example });

const READ_ONLY = 'Export-only reference. If it is present in an uploaded file it is read for warnings but NEVER written.';

export const SUBSCRIBER_CSV_COLUMNS: readonly SubscriberCsvColumn[] = [
  col('email', 'import', 'either', 'email (max 254)',
    'The contact’s email address and the PRIMARY way a row is matched to an existing contact. It is trimmed and lower-cased (Ana@Example.com = ana@example.com); an address that is already stored as the contact’s primary or additional email matches that contact → UPDATE; an unknown address → CREATE. Leave it blank only for a phone-only contact: every row needs an email OR a phone number.',
    'One valid email address, or blank when the row has a phone number', 'ana.rahman@example.com'),
  col('name', 'import', 'no', `text (max ${NAME_MAX})`,
    'The contact’s name. A blank cell keeps the current name; a value replaces it. Leading = + - @ characters are removed so a name can never run as a spreadsheet formula.',
    'Any text', 'Ana Rahman'),
  col('phone', 'import', 'either', 'phone number',
    'Mobile / WhatsApp number. When the email cell is blank the phone number is the matching identifier (phone-only contact): exactly one existing contact with that number → UPDATE, none → CREATE a phone-only contact, more than one → the row is rejected as ambiguous. Stored as international digits (01712345678 and +880 1712-345678 both become 8801712345678). A blank cell keeps the current number. A number cannot be added or changed on a contact whose marketing consent was recorded for the current number (it would need fresh consent): that row’s other changes still apply and the preview says so.',
    'Bangladesh mobile (01XXXXXXXXX / +8801XXXXXXXXX) or an international number of 8–15 digits; required when email is blank', '01712345678'),
  col('subscriberId', 'reference', 'no', 'id',
    `The contact’s system id from an export. Used only as a safety check: if it is present and belongs to a different contact than the email matches, the row is rejected. ${READ_ONLY}`,
    'An id copied from an export', ''),
  col('extraEmails', 'reference', 'no', 'email list',
    `The contact’s additional email addresses, separated by ; . ${READ_ONLY} Edit additional addresses on the contact itself.`,
    'Exported by the system', ''),
  col('source', 'reference', 'no', 'text',
    `Where the contact came from (signup, admin, import). ${READ_ONLY} A contact created by CSV always gets the source "import".`,
    'Exported by the system', 'import'),
  col('consentStatus', 'reference', 'no', 'enum',
    `The contact’s marketing consent (the subscription status): NONE, OPTED_IN or WITHDRAWN. ${READ_ONLY} A value that differs from the stored one is flagged in the preview and ignored. Any other value is an error.`,
    'NONE, OPTED_IN or WITHDRAWN', 'NONE'),
  col('consentAt', 'reference', 'no', 'ISO date-time', `When consent was recorded. ${READ_ONLY}`, 'Exported by the system', ''),
  col('consentSource', 'reference', 'no', 'text', `How consent was recorded (signup_form, admin_manual, reconsent …). ${READ_ONLY}`, 'Exported by the system', ''),
  col('consentNote', 'reference', 'no', 'text', `The evidence note stored with the consent. ${READ_ONLY}`, 'Exported by the system', ''),
  col('consentTextVersion', 'reference', 'no', 'text', `Version of the sign-up wording the person agreed to. ${READ_ONLY}`, 'Exported by the system', ''),
  col('withdrawnAt', 'reference', 'no', 'ISO date-time', `When the contact withdrew consent. ${READ_ONLY}`, 'Exported by the system', ''),
  col('emailUnsubscribed', 'reference', 'no', 'yes / no',
    `yes when the contact’s email address is on the unsubscribe / suppression list. ${READ_ONLY} An import never lifts a suppression.`,
    'Exported by the system', 'no'),
  col('createdAt', 'reference', 'no', 'ISO date-time', `When the contact was created. ${READ_ONLY} (Contacts have no “updated at” field.)`, 'Exported by the system', ''),
];

export const IMPORT_COLUMNS: readonly string[] = SUBSCRIBER_CSV_COLUMNS.filter((c) => c.kind === 'import').map((c) => c.name);
export const REFERENCE_COLUMNS: readonly string[] = SUBSCRIBER_CSV_COLUMNS.filter((c) => c.kind === 'reference').map((c) => c.name);
/** Export header = every column, so an export can be edited and uploaded again. */
export const EXPORT_COLUMNS: readonly string[] = SUBSCRIBER_CSV_COLUMNS.map((c) => c.name);
/** Template header = only the columns an import acts on. */
export const TEMPLATE_COLUMNS: readonly string[] = IMPORT_COLUMNS;
export const SUPPORTED_COLUMNS = new Set<string>(EXPORT_COLUMNS);
/** Reference columns holding consent EVIDENCE (a value here on a new contact can never be stored). */
export const EVIDENCE_COLUMNS = ['consentAt', 'consentSource', 'consentNote', 'consentTextVersion', 'withdrawnAt'] as const;

const CANONICAL = new Map<string, string>(EXPORT_COLUMNS.map((c) => [c.toLowerCase(), c]));
/** Case-insensitive header lookup so " Email " / "EMAIL" map to the canonical column. */
export const canonicalColumn = (h: string): string => CANONICAL.get(h.trim().toLowerCase()) ?? h.trim();

// ---------------------------------------------------------------------------------------------------------------------
// Field guide (served as JSON by the API and rendered by the admin screen — generated from the registry)
// ---------------------------------------------------------------------------------------------------------------------
export function fieldGuide() {
  return {
    limits: {
      maxFileSizeBytes: CSV_MAX_BYTES,
      maxFileSizeLabel: `${CSV_MAX_BYTES / 1024 / 1024} MB`,
      maxRows: CSV_MAX_ROWS,
      maxColumns: CSV_MAX_COLUMNS,
      batchSize: CSV_BATCH_SIZE,
      maxExportRows: EXPORT_MAX_ROWS,
      encoding: 'UTF-8 (a BOM is fine). In Excel choose “CSV UTF-8 (Comma delimited)”.',
      delimiter: 'comma',
    },
    consentStatuses: [...CONSENT_STATUSES],
    columns: SUBSCRIBER_CSV_COLUMNS.map((c) => ({ ...c })),
    rules: {
      matching: [
        'Every row needs an email OR a phone number; a row with neither is rejected.',
        'EMAIL is the primary matching identifier. The address is trimmed and lower-cased before it is compared, exactly like the sign-up form and the contact editor.',
        'If the email cell is blank, the normalised PHONE number is the matching identifier (phone-only contacts): exactly one contact with that number → UPDATE, none → CREATE a phone-only contact, several → rejected as ambiguous.',
        'If the email matches one contact but the phone number belongs to a different contact, the row is rejected.',
        'An address that is the contact’s primary OR additional email matches that contact: found → UPDATE, not found → CREATE.',
        'The same email (or, for phone-only rows, the same phone number) twice in one file: the first row is used, every later row is reported as a duplicate and not imported.',
                'A contact is never created twice: two people importing the same address at the same moment still end up with one contact.',
        'Rows with nothing to change are shown as SKIP (no change). Contacts are never deleted by CSV.',
      ],
      blankCells: [
        'A blank cell or a missing column keeps the current value. Nothing is ever erased by accident.',
        'There is no way to empty a name or phone by CSV; use the contact editor.',
      ],
      consent: [
        'IMPORTING A LIST DOES NOT GIVE MARKETING CONSENT. A file full of email addresses is not proof that anyone agreed to receive marketing.',
        'A contact created by CSV is stored with consent NONE and will not receive any campaign.',
        'No cell can opt a contact in: consentStatus, consentAt, consentSource, consentNote, consentTextVersion and withdrawnAt are never written, whatever they contain, and blank cells never change anything either.',
        'An existing OPTED_IN contact keeps all of its consent evidence; its name can be updated, and a phone change is refused (fresh consent would be needed).',
        'An existing WITHDRAWN or unsubscribed contact stays withdrawn / unsubscribed even if the file says OPTED_IN. An import never lifts an unsubscribe.',
        'To record consent use “Record consent” on the contact (needs the consent permission and an evidence note). No timestamps, IP addresses, user agents or sources are ever made up by an import.',
        'Importing sends no email, WhatsApp or SMS and starts no campaign.',
      ],
      safety: [
        'Cells that start with = + - @ are written with a leading apostrophe in exports so Excel treats them as text; the apostrophe is removed again on import.',
        'Unknown columns are ignored with a warning; their values are NOT imported.',
        'Invalid rows are never imported. Download the error report, fix the file and upload it again.',
        'The same file can be uploaded again: existing contacts simply match and show “no change”.',
      ],
    },
    examples: {
      simple: 'email,name,phone\nana.rahman@example.com,Ana Rahman,01712345678',
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// CSV writing
// ---------------------------------------------------------------------------------------------------------------------
export const templateCsv = () => toCsv(TEMPLATE_COLUMNS, []);
export const sampleCsv = (rows: Record<string, string>[]) => toCsv(TEMPLATE_COLUMNS, rows, true);

export interface SampleContext {
  /** true when the (normalised) email is already a contact, so the sample never collides with real data */
  emailTaken: (email: string) => boolean;
  phoneTaken: (digits: string) => boolean;
}

/**
 * Sample rows built from the real column registry. Every address is on the reserved example.com domain, none belongs
 * to an existing contact and none of the phones is in use, so the sample is previewed as CREATE rows by the SAME
 * pipeline as an uploaded file. It demonstrates quoting (comma in a name) and non-Latin text.
 */
export function buildSampleRows(ctx: SampleContext): Record<string, string>[] {
  const free = (n: number) => !ctx.emailTaken(`sample.subscriber${n}@example.com`);
  let n = 1;
  while (n < 100_000 && !free(n)) n += 4;
  const phone = (k: number): string => {
    let d = 1712000000 + n * 10 + k;
    while (ctx.phoneTaken(`880${d}`)) d += 1;
    return `0${d}`;
  };
  return [
    { email: `sample.subscriber${n}@example.com`, name: 'Ana Rahman', phone: phone(1) },
    { email: `sample.subscriber${n + 1}@example.com`, name: 'Rahman, Karim "Kal"', phone: phone(2) },
    { email: `sample.subscriber${n + 2}@example.com`, name: 'মীনা আক্তার', phone: '' },
    { email: `sample.subscriber${n + 3}@example.com`, name: '', phone: '' },
    // phone-only contact: the email cell is blank, the phone number identifies the row
    { email: '', name: 'Phone Only Contact', phone: phone(3) },
  ];
}

/** File name / type / size checks (this importer's own 2 MB limit, then the shared 12A name + MIME checks). */
export function assertSubscriberCsvUpload(file: { buffer?: Buffer; originalname?: string; mimetype?: string } | undefined): Buffer {
  if (file?.buffer && file.buffer.length > CSV_MAX_BYTES) {
    throw new CsvInputError(`The file is larger than ${CSV_MAX_BYTES / 1024 / 1024} MB. Split it into smaller files.`, 'TOO_LARGE');
  }
  return assertCsvUpload(file);
}

// ---------------------------------------------------------------------------------------------------------------------
// Parsing an uploaded file
// ---------------------------------------------------------------------------------------------------------------------
export interface RawRow {
  line: number;
  cells: Record<string, string>;
}

export interface ParsedSubscriberCsv {
  header: string[];
  rows: RawRow[];
  /** columns the importer does not know (ignored) */
  unknownColumns: string[];
  /** read-only reference columns present in the file (read for warnings, never written) */
  referenceColumns: string[];
}

export function parseSubscriberCsv(buffer: Buffer): ParsedSubscriberCsv {
  const parsed = parseCsvBuffer(buffer, {
    maxRows: CSV_MAX_ROWS,
    maxColumns: CSV_MAX_COLUMNS,
    maxCellChars: CSV_MAX_CELL_CHARS,
    canonicalize: canonicalColumn,
  });
  if (!parsed.header.includes('email') && !parsed.header.includes('phone')) {
    throw new CsvInputError('The file has no "email" or "phone" column. Download the template for the expected header.', 'NO_IDENTIFIER_COLUMN');
  }
  if (parsed.records.length === 0) throw new CsvInputError('The uploaded file has no data rows.', 'NO_ROWS');
  return {
    header: parsed.header,
    rows: parsed.records.map((r) => ({ line: r.line, cells: r.cells })),
    unknownColumns: parsed.header.filter((h) => !SUPPORTED_COLUMNS.has(h)),
    referenceColumns: parsed.header.filter((h) => REFERENCE_COLUMNS.includes(h)),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Row model
// ---------------------------------------------------------------------------------------------------------------------
export type RowAction = 'CREATE' | 'UPDATE' | 'SKIP';
export type RowStatus = 'VALID' | 'UNCHANGED' | 'INVALID' | 'DUPLICATE';
export type RowOutcome = 'CREATED' | 'UPDATED' | 'UNCHANGED' | 'FAILED';

/** What one CSV line says after cleaning (no database involved). */
export interface ParsedRow {
  line: number;
  /** the address as typed (trimmed), for messages and the error report */
  rawEmail: string;
  /** the phone as typed (trimmed), for messages and the error report */
  rawPhone: string;
  email: string | null;
  name: string | null;
  phone: string | null;
  subscriberId: string | null;
  /** consentStatus cell, upper-cased; null when blank */
  consentInput: ConsentStatusValue | null;
  /** true when any consent-evidence cell (consentAt, consentNote …) holds a value */
  evidenceInput: boolean;
  errors: string[];
}

/** A parsed row plus what the planner decided. This is what a batch stores. */
export interface PlannedRow extends ParsedRow {
  action: RowAction;
  status: RowStatus;
  warnings: string[];
  /** which profile fields an UPDATE will change: 'name' | 'phone' */
  changes: string[];
  matchedId: string | null;
  /** a requested change or consent value was deliberately NOT applied */
  safetySkipped: boolean;
  outcome?: RowOutcome;
  failure?: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** "opted in", "Opted-In", "OPTED_IN" → OPTED_IN. Anything else → undefined. */
export function parseConsentValue(raw: string): ConsentStatusValue | undefined {
  const v = raw.trim().toUpperCase().replace(/[\s-]+/g, '_');
  return (CONSENT_STATUSES as readonly string[]).includes(v) ? (v as ConsentStatusValue) : undefined;
}

/** Turns one CSV line into a ParsedRow, collecting every cell-level problem (never throws). */
export function parseRow(raw: RawRow): ParsedRow {
  const errors: string[] = [];
  const get = (c: string) => readCell(raw.cells[c]);

  const emailCell = get('email');
  let email: string | null = null;
  let rawEmail = '';
  if (emailCell === null) errors.push('Clearing an email is not supported by CSV import; leave the cell blank');
  else if (emailCell !== undefined) {
    rawEmail = emailCell.slice(0, 254);
    email = normalizeEmail(emailCell);
    if (!email) errors.push(`"${emailCell.slice(0, 60)}" is not a valid email address`);
  }

  let name: string | null = null;
  const nameCell = get('name');
  if (nameCell === null) errors.push('Clearing a name is not supported by CSV import; edit the contact instead');
  else if (nameCell !== undefined) {
    if (nameCell.length > NAME_MAX) errors.push(`Name is longer than ${NAME_MAX} characters`);
    else {
      name = cleanCell(nameCell, NAME_MAX) || null;
      if (!name) errors.push('Name has no usable text (it may only contain = + - @ characters)');
    }
  }

  let phone: string | null = null;
  let rawPhone = '';
  const phoneCell = get('phone');
  if (phoneCell === null) errors.push('Clearing a phone number is not supported by CSV import; leave the cell blank');
  else if (phoneCell !== undefined) {
    rawPhone = phoneCell.slice(0, 40);
    phone = normalizePhone(phoneCell);
    if (!phone) errors.push(`"${phoneCell.slice(0, 40)}" is not a valid phone number`);
  }
  if (emailCell === undefined && phoneCell === undefined) errors.push('Provide an email address or a phone number (at least one is required)');

  let subscriberId: string | null = null;
  const idCell = get('subscriberId');
  if (typeof idCell === 'string') {
    if (UUID_RE.test(idCell)) subscriberId = idCell.toLowerCase();
    else errors.push('subscriberId is not a valid id (leave it blank or keep the value from the export)');
  }

  let consentInput: ConsentStatusValue | null = null;
  const consentCell = get('consentStatus');
  if (typeof consentCell === 'string') {
    const v = parseConsentValue(consentCell);
    if (!v) errors.push(`"${consentCell.slice(0, 40)}" is not a valid consentStatus. Allowed values: ${CONSENT_STATUSES.join(', ')}`);
    else consentInput = v;
  } else if (consentCell === null) errors.push('consentStatus cannot be "[clear]". Allowed values: NONE, OPTED_IN, WITHDRAWN');

  const evidenceInput = EVIDENCE_COLUMNS.some((c) => {
    const v = get(c);
    return v !== undefined;
  });

  return { line: raw.line, rawEmail, rawPhone, email, name, phone, subscriberId, consentInput, evidenceInput, errors };
}

// ---------------------------------------------------------------------------------------------------------------------
// Planning: what a parsed row would do to the contact it matches (pure; the caller supplies the database facts)
// ---------------------------------------------------------------------------------------------------------------------

/** The stored facts about an existing contact that planning needs. */
export interface ExistingContact {
  id: string;
  email: string | null;
  extraEmails: string[];
  name: string | null;
  phone: string | null;
  consentStatus: ConsentStatusValue;
  consentSource: string | null;
}

export interface PlanContext {
  /** every existing contact that owns this email as primary or additional address (normally 0 or 1) */
  matches: ExistingContact[];
  /** every existing contact that owns this phone number (normally 0 or 1; several = ambiguous for a phone-only row) */
  phoneMatches: ExistingContact[];
}

const CONSENT_LABEL: Record<ConsentStatusValue, string> = { NONE: 'no consent', OPTED_IN: 'opted in', WITHDRAWN: 'withdrawn' };

/**
 * Decides CREATE / UPDATE / SKIP for one parsed row. Consent is NEVER an input: the only profile fields that can change
 * are name and phone, and a phone change that would carry old consent over to a new number is refused (policy:
 * freshConsentRequired, the same rule the contact editor applies).
 */
export function planOne(row: ParsedRow, ctx: PlanContext): PlannedRow {
  const errors = [...row.errors];
  const warnings: string[] = [];
  const base = { ...row, warnings, changes: [] as string[], matchedId: null as string | null, safetySkipped: false };
  const invalid = (): PlannedRow => ({ ...base, errors, action: 'SKIP', status: 'INVALID' });
  const uniq = (l: ExistingContact[]) => [...new Map(l.map((m) => [m.id, m])).values()];

  const emailMatches = row.email ? uniq(ctx.matches) : [];
  const phoneMatches = row.phone ? uniq(ctx.phoneMatches) : [];
  let existing: ExistingContact | null = null;
  if (row.email) {
    // email is the primary identifier
    if (emailMatches.length > 1) errors.push('This email matches more than one existing contact. Resolve the duplicate contacts first.');
    existing = emailMatches.length === 1 ? emailMatches[0] : null;
    if (row.phone && phoneMatches.some((c) => c.id !== (existing?.id ?? null))) errors.push('This phone number already belongs to a different contact');
  } else if (row.phone) {
    // phone-only row: the normalised phone number is the identifier
    if (phoneMatches.length > 1) errors.push('This phone number matches more than one existing contact, so the row is ambiguous. Resolve the duplicate contacts first.');
    existing = phoneMatches.length === 1 ? phoneMatches[0] : null;
  }

  if (existing && row.subscriberId && row.subscriberId !== existing.id) {
    errors.push('subscriberId belongs to a different contact than this email or phone number. Check that the row was not edited by mistake.');
  }
  if (errors.length > 0) return invalid();

  if (!existing) {
    if (row.subscriberId) warnings.push('subscriberId was ignored: no existing contact has this email or phone number, so a new contact is created.');
    let safety = false;
    if (row.consentInput === 'OPTED_IN' || row.consentInput === 'WITHDRAWN') {
      safety = true;
      warnings.push(`consentStatus "${row.consentInput}" in the file was ignored. New contacts are created WITHOUT marketing consent; record consent on the contact with evidence.`);
    }
    if (row.evidenceInput) {
      safety = true;
      warnings.push('Consent evidence cells (date, source, note …) were ignored. An import never stores consent evidence.');
    }
    return { ...base, errors, action: 'CREATE', status: 'VALID', changes: ['create'], safetySkipped: safety };
  }

  const changes: string[] = [];
  let safety = false;
  base.matchedId = existing.id;
  if (row.email && existing.email !== row.email) warnings.push('Matched through an additional email address of this contact.');
  if (row.name && row.name !== existing.name) changes.push('name');
  if (row.phone && row.phone !== existing.phone) {
    const needsFresh = freshConsentRequired(
      { email: existing.email, extraEmails: existing.extraEmails, phone: existing.phone, consentStatus: existing.consentStatus, consentSource: existing.consentSource },
      { email: existing.email, extraEmails: existing.extraEmails, phone: row.phone },
    );
    if (needsFresh) {
      safety = true;
      warnings.push('Phone number was NOT changed: this contact’s marketing consent was recorded for the current number. Edit the contact and record fresh consent to change it.');
    } else changes.push('phone');
  }
  if (row.consentInput && row.consentInput !== existing.consentStatus) {
    safety = true;
    warnings.push(
      row.consentInput === 'OPTED_IN'
        ? `File says OPTED_IN but this contact is ${CONSENT_LABEL[existing.consentStatus]}: consent was NOT changed. ${existing.consentStatus === 'WITHDRAWN' ? 'A withdrawn / unsubscribed contact needs an explicit re-consent with evidence.' : 'Use “Record consent” on the contact.'}`
        : `File says ${row.consentInput} but this contact is ${CONSENT_LABEL[existing.consentStatus]}: consent was NOT changed by the import.`,
    );
  }
  const action: RowAction = changes.length ? 'UPDATE' : 'SKIP';
  return { ...base, errors, action, status: changes.length ? 'VALID' : 'UNCHANGED', changes, safetySkipped: safety };
}

export interface PlanLookups {
  matchesFor: (email: string) => ExistingContact[];
  phoneMatchesFor: (phone: string) => ExistingContact[];
}

/**
 * Plans a whole file in line order. In-file duplicates: the FIRST row with an email (or phone) is planned normally,
 * every later one is marked DUPLICATE and never imported.
 */
export function planRows(rows: ParsedRow[], look: PlanLookups): PlannedRow[] {
  const seenEmail = new Map<string, number>();
  const seenPhone = new Map<string, number>();
  const out: PlannedRow[] = [];
  const reject = (row: ParsedRow, status: RowStatus, message: string): PlannedRow => ({
    ...row, errors: [message], action: 'SKIP', status, warnings: [], changes: [], matchedId: null, safetySkipped: false,
  });
  for (const row of rows) {
    if (row.errors.length === 0 && (row.email || row.phone)) {
      if (row.email) {
        const first = seenEmail.get(row.email);
        if (first !== undefined) {
          out.push(reject(row, 'DUPLICATE', `Duplicate email: the same address appears on row ${first}. Only the first row is imported.`));
          continue;
        }
        const phoneFirst = row.phone ? seenPhone.get(row.phone) : undefined;
        if (phoneFirst !== undefined) {
          out.push(reject(row, 'INVALID', `This phone number is already used by row ${phoneFirst} (a different email).`));
          continue;
        }
        seenEmail.set(row.email, row.line);
      } else {
        const first = seenPhone.get(row.phone as string);
        if (first !== undefined) {
          out.push(reject(row, 'DUPLICATE', `Duplicate phone number: the same number appears on row ${first}. Only the first row is imported.`));
          continue;
        }
      }
      if (row.phone) seenPhone.set(row.phone, row.line);
    }
    out.push(planOne(row, { matches: row.email ? look.matchesFor(row.email) : [], phoneMatches: row.phone ? look.phoneMatchesFor(row.phone) : [] }));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Summaries
// ---------------------------------------------------------------------------------------------------------------------
export function previewSummary(rows: PlannedRow[]) {
  const has = (r: PlannedRow, re: RegExp) => r.errors.some((e) => re.test(e));
  return {
    totalRows: rows.length,
    validRows: rows.filter((r) => r.status === 'VALID').length,
    invalidRows: rows.filter((r) => r.status === 'INVALID').length,
    duplicateRows: rows.filter((r) => r.status === 'DUPLICATE').length,
    newSubscribers: rows.filter((r) => r.action === 'CREATE').length,
    toUpdate: rows.filter((r) => r.action === 'UPDATE').length,
    unchanged: rows.filter((r) => r.status === 'UNCHANGED').length,
    invalidEmails: rows.filter((r) => has(r, /valid email address/i)).length,
    missingIdentifier: rows.filter((r) => has(r, /Provide an email address or a phone/i)).length,
    phoneOnlyRows: rows.filter((r) => !r.email && !!r.phone && r.status !== 'INVALID').length,
    invalidStatusValues: rows.filter((r) => has(r, /consentStatus/)).length,
    consentWarnings: rows.filter((r) => r.warnings.some((w) => /consent/i.test(w))).length,
    skippedForSafety: rows.filter((r) => r.safetySkipped).length,
    willBeOptedIn: 0, // an import can never opt anyone in; the figure is shown so the screen can say so explicitly
  };
}

export function resultSummary(rows: PlannedRow[]) {
  const n = (o: RowOutcome) => rows.filter((r) => r.outcome === o).length;
  return {
    totalRows: rows.length,
    created: n('CREATED'),
    updated: n('UPDATED'),
    unchanged: rows.filter((r) => r.outcome === 'UNCHANGED' || (!r.outcome && r.status === 'UNCHANGED')).length,
    failed: n('FAILED'),
    invalid: rows.filter((r) => r.status === 'INVALID').length,
    duplicates: rows.filter((r) => r.status === 'DUPLICATE').length,
    skippedForSafety: rows.filter((r) => r.safetySkipped).length,
    optedIn: 0,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------------------------------------------------
export interface ExportContactLike {
  id: string;
  email: string | null;
  extraEmails: string[];
  name: string | null;
  phone: string | null;
  source: string;
  consentStatus: string;
  consentAt: Date | null;
  consentSource: string | null;
  consentNote: string | null;
  consentTextVersion: string | null;
  withdrawnAt: Date | null;
  createdAt: Date;
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : '');
const text = (v: unknown) => (v === null || v === undefined ? '' : String(v));

/**
 * One export record. Deliberately NOT exported: consentRecordedById (an internal user id), per-channel send state and
 * errors, and anything outside the contact row. `emailUnsubscribed` comes from the suppression list.
 */
export function contactToRecord(c: ExportContactLike, emailSuppressed: boolean): Record<string, string> {
  return {
    email: text(c.email),
    name: text(c.name),
    phone: text(c.phone),
    subscriberId: c.id,
    extraEmails: (c.extraEmails ?? []).join(';'),
    source: text(c.source),
    consentStatus: text(c.consentStatus),
    consentAt: iso(c.consentAt),
    consentSource: text(c.consentSource),
    consentNote: text(c.consentNote),
    consentTextVersion: text(c.consentTextVersion),
    withdrawnAt: iso(c.withdrawnAt),
    emailUnsubscribed: emailSuppressed ? 'yes' : 'no',
    createdAt: iso(c.createdAt),
  };
}

/** The first chunk carries the UTF-8 BOM and the header; every cell of every record is formula-guarded. */
export function exportHeaderChunk(): string {
  return '﻿' + EXPORT_COLUMNS.map((h) => csvRow([h], { [h]: h })).join(',') + '\r\n';
}
export function exportRecordLine(rec: Record<string, string>): string {
  return csvRow(EXPORT_COLUMNS, rec, true) + '\r\n';
}

export const exportFileName = (now: Date = new Date()) =>
  `cartstacks-scale-newsletter-subscribers-${now.toISOString().slice(0, 16).replace(/[-:T]/g, '').replace(/^(\d{8})(\d{4})$/, '$1-$2')}.csv`;

// ---------------------------------------------------------------------------------------------------------------------
// Error report (every row that was not imported cleanly, plus rows with warnings)
// ---------------------------------------------------------------------------------------------------------------------
export const ERROR_REPORT_COLUMNS = ['row', 'email', 'phone', 'action', 'status', 'outcome', 'errors', 'warnings'] as const;

export function errorReportRows(rows: PlannedRow[]): Record<string, string>[] {
  return rows
    .filter((r) => r.errors.length > 0 || r.warnings.length > 0 || r.outcome === 'FAILED')
    .map((r) => ({
      row: String(r.line),
      email: r.rawEmail,
      phone: r.rawPhone,
      action: r.action,
      status: r.status,
      outcome: r.outcome ?? '',
      errors: [...r.errors, ...(r.failure ? [r.failure] : [])].join(' | '),
      warnings: r.warnings.join(' | '),
    }));
}

export const errorReportCsv = (rows: PlannedRow[]) => toCsv([...ERROR_REPORT_COLUMNS], errorReportRows(rows), true);

export { guardFormula };
