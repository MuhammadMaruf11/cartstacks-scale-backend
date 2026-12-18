import { BadRequestException } from '@nestjs/common';
import { AttributeInputType, AttributeUsage } from '@prisma/client';

// DYNAMIC ATTRIBUTE ENGINE — single source of truth for what each input type
// can do and how its values are validated/normalized. Used by:
//   * AttributesService  — validates an attribute definition (config, options)
//   * ProductAttributesService — validates the values a product/variation holds
// The admin UI keeps a static presentation copy of the input-type list
// (frontend: attribute-engine.ts); THIS file is the authority on validation.

const T = AttributeInputType;

/** Input types whose values come from a configured option list. */
export const OPTION_INPUT_TYPES: AttributeInputType[] = [
  T.SELECT,
  T.MULTI_SELECT,
  T.RADIO,
  T.COLOR,
  T.SWATCH,
];

/** Option-based types where exactly one option is chosen. */
export const SINGLE_OPTION_TYPES: AttributeInputType[] = [
  T.SELECT,
  T.RADIO,
  T.COLOR,
  T.SWATCH,
];

/**
 * Types that can drive variations. A variation holds exactly ONE value per
 * variation attribute, so multi-value / structured / long-form types
 * (MULTI_SELECT, LONG_TEXT, CHECKBOX, DATE, RANGE, FILE) are specification-only.
 */
export const VARIATION_CAPABLE_TYPES: AttributeInputType[] = [
  T.SELECT,
  T.RADIO,
  T.COLOR,
  T.SWATCH,
  T.SHORT_TEXT,
  T.NUMBER,
  T.DECIMAL,
  T.MEASUREMENT,
];

export const isOptionType = (t: AttributeInputType) =>
  OPTION_INPUT_TYPES.includes(t);
export const isVariationCapable = (t: AttributeInputType) =>
  VARIATION_CAPABLE_TYPES.includes(t);

export type OptionDisplay = 'dropdown' | 'buttons' | 'chips' | 'swatch';
const OPTION_DISPLAYS_BY_TYPE: Partial<
  Record<AttributeInputType, OptionDisplay[]>
> = {
  [T.SELECT]: ['dropdown', 'buttons'],
  [T.RADIO]: ['buttons'],
  [T.MULTI_SELECT]: ['dropdown', 'chips'],
  [T.COLOR]: ['swatch', 'dropdown'],
  [T.SWATCH]: ['swatch', 'dropdown'],
};

// ---------------------------------------------------------------------------
// Keys / slugs
// ---------------------------------------------------------------------------

/** Normalized identity for labels/values: trim, collapse spaces, lowercase. */
export function normalizeKey(raw: string): string {
  return String(raw ?? '')
    .normalize('NFKC')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/** URL/machine-safe slug. Falls back to '' when nothing usable remains. */
export function slugify(raw: string): string {
  return normalizeKey(raw)
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/(^-|-$)/g, '');
}

const HEX_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
export function normalizeHex(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return null;
  }
  const v = String(raw).trim();
  if (!HEX_RE.test(v)) {
    throw new BadRequestException(
      `"${raw}" is not a valid hex color (use #RGB or #RRGGBB).`,
    );
  }
  return v.toUpperCase();
}

// ---------------------------------------------------------------------------
// Config (type-specific settings)
// ---------------------------------------------------------------------------

export interface AttributeConfig {
  // text
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  // number / decimal / range / measurement
  min?: number;
  max?: number;
  step?: number;
  precision?: number;
  unit?: string;
  units?: string[];
  // date
  minDate?: string;
  maxDate?: string;
  // option based
  optionDisplay?: OptionDisplay;
  minSelections?: number;
  maxSelections?: number;
  // file
  accept?: 'image' | 'document' | 'any';
}

function bad(msg: string): never {
  throw new BadRequestException(msg);
}

function optNumber(
  raw: unknown,
  name: string,
  opts: { integer?: boolean; min?: number } = {},
): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) bad(`${name} must be a number.`);
  if (opts.integer && !Number.isInteger(n)) bad(`${name} must be a whole number.`);
  if (opts.min !== undefined && n < opts.min) {
    bad(`${name} must be at least ${opts.min}.`);
  }
  return n;
}

function optString(raw: unknown, name: string, max = 100): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const s = String(raw).trim();
  if (!s) return undefined;
  if (s.length > max) bad(`${name} must be at most ${max} characters.`);
  return s;
}

function isIsoDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/**
 * Keeps ONLY the config keys that are meaningful for `inputType` and validates
 * them. Irrelevant keys are dropped, never stored.
 */
export function sanitizeConfig(
  inputType: AttributeInputType,
  raw: unknown,
): AttributeConfig {
  const c = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const out: AttributeConfig = {};

  switch (inputType) {
    case T.SHORT_TEXT:
    case T.LONG_TEXT: {
      const minLength = optNumber(c.minLength, 'Minimum length', { integer: true, min: 0 });
      const maxLength = optNumber(c.maxLength, 'Maximum length', { integer: true, min: 1 });
      if (minLength !== undefined) out.minLength = minLength;
      if (maxLength !== undefined) out.maxLength = maxLength;
      if (minLength !== undefined && maxLength !== undefined && minLength > maxLength) {
        bad('Minimum length cannot be greater than maximum length.');
      }
      if (inputType === T.SHORT_TEXT) {
        const pattern = optString(c.pattern, 'Pattern', 200);
        if (pattern) {
          try {
            new RegExp(pattern);
          } catch {
            bad('Pattern is not a valid regular expression.');
          }
          out.pattern = pattern;
        }
      }
      break;
    }
    case T.NUMBER:
    case T.DECIMAL: {
      const min = optNumber(c.min, 'Minimum');
      const max = optNumber(c.max, 'Maximum');
      if (min !== undefined) out.min = min;
      if (max !== undefined) out.max = max;
      if (min !== undefined && max !== undefined && min > max) {
        bad('Minimum cannot be greater than maximum.');
      }
      const step = optNumber(c.step, 'Step', { min: 0 });
      if (step !== undefined && step > 0) out.step = step;
      if (inputType === T.DECIMAL) {
        out.precision = optNumber(c.precision, 'Decimal places', { integer: true, min: 0 }) ?? 2;
        if (out.precision > 6) bad('Decimal places cannot exceed 6.');
      }
      const unit = optString(c.unit, 'Unit', 20);
      if (unit) out.unit = unit;
      break;
    }
    case T.MEASUREMENT: {
      const min = optNumber(c.min, 'Minimum');
      const max = optNumber(c.max, 'Maximum');
      if (min !== undefined) out.min = min;
      if (max !== undefined) out.max = max;
      if (min !== undefined && max !== undefined && min > max) {
        bad('Minimum cannot be greater than maximum.');
      }
      out.precision = optNumber(c.precision, 'Decimal places', { integer: true, min: 0 }) ?? 2;
      if (out.precision > 6) bad('Decimal places cannot exceed 6.');
      const rawUnits = Array.isArray(c.units) ? c.units : [];
      const units = Array.from(
        new Map(
          rawUnits
            .map((u) => optString(u, 'Unit', 20))
            .filter((u): u is string => !!u)
            .map((u) => [normalizeKey(u), u] as const),
        ).values(),
      );
      const unit = optString(c.unit, 'Unit', 20);
      if (units.length === 0 && !unit) {
        bad('A measurement attribute needs at least one unit (e.g. kg, cm).');
      }
      if (units.length > 0) {
        out.units = units;
        out.unit = unit && units.some((u) => normalizeKey(u) === normalizeKey(unit)) ? unit : units[0];
      } else {
        out.unit = unit;
      }
      break;
    }
    case T.RANGE: {
      const min = optNumber(c.min, 'Minimum');
      const max = optNumber(c.max, 'Maximum');
      if (min !== undefined) out.min = min;
      if (max !== undefined) out.max = max;
      if (min !== undefined && max !== undefined && min > max) {
        bad('Minimum cannot be greater than maximum.');
      }
      const step = optNumber(c.step, 'Step', { min: 0 });
      if (step !== undefined && step > 0) out.step = step;
      const unit = optString(c.unit, 'Unit', 20);
      if (unit) out.unit = unit;
      break;
    }
    case T.DATE: {
      const minDate = optString(c.minDate, 'Earliest date', 10);
      const maxDate = optString(c.maxDate, 'Latest date', 10);
      if (minDate) {
        if (!isIsoDate(minDate)) bad('Earliest date must be YYYY-MM-DD.');
        out.minDate = minDate;
      }
      if (maxDate) {
        if (!isIsoDate(maxDate)) bad('Latest date must be YYYY-MM-DD.');
        out.maxDate = maxDate;
      }
      if (out.minDate && out.maxDate && out.minDate > out.maxDate) {
        bad('Earliest date cannot be after the latest date.');
      }
      break;
    }
    case T.FILE: {
      const accept = optString(c.accept, 'Accepted files', 20) ?? 'any';
      if (!['image', 'document', 'any'].includes(accept)) {
        bad('Accepted files must be image, document or any.');
      }
      out.accept = accept as AttributeConfig['accept'];
      break;
    }
    case T.CHECKBOX:
      break;
    default: {
      // option-based types
      const allowed = OPTION_DISPLAYS_BY_TYPE[inputType] ?? [];
      const display = optString(c.optionDisplay, 'Option display', 20);
      if (display) {
        if (!allowed.includes(display as OptionDisplay)) {
          bad(`Option display "${display}" is not available for this input type.`);
        }
        out.optionDisplay = display as OptionDisplay;
      } else if (allowed.length) {
        out.optionDisplay = allowed[0];
      }
      if (inputType === T.MULTI_SELECT) {
        const minS = optNumber(c.minSelections, 'Minimum selections', { integer: true, min: 0 });
        const maxS = optNumber(c.maxSelections, 'Maximum selections', { integer: true, min: 1 });
        if (minS !== undefined) out.minSelections = minS;
        if (maxS !== undefined) out.maxSelections = maxS;
        if (minS !== undefined && maxS !== undefined && minS > maxS) {
          bad('Minimum selections cannot exceed maximum selections.');
        }
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Value validation / normalization
// ---------------------------------------------------------------------------

export interface AttributeDefinitionLike {
  id: string;
  name: string;
  inputType: AttributeInputType;
  config: unknown;
}

const cfg = (a: AttributeDefinitionLike) => (a.config ?? {}) as AttributeConfig;

function checkNumberBounds(a: AttributeDefinitionLike, n: number, label = a.name) {
  const c = cfg(a);
  if (c.min !== undefined && n < c.min) bad(`${label}: must be at least ${c.min}.`);
  if (c.max !== undefined && n > c.max) bad(`${label}: must be at most ${c.max}.`);
}

function decimalsOf(n: number): number {
  const s = String(n);
  if (s.includes('e-')) return Number(s.split('e-')[1]);
  const i = s.indexOf('.');
  return i === -1 ? 0 : s.length - i - 1;
}

function checkStep(a: AttributeDefinitionLike, n: number) {
  const c = cfg(a);
  if (!c.step || c.step <= 0) return;
  const base = c.min ?? 0;
  const q = (n - base) / c.step;
  if (Math.abs(q - Math.round(q)) > 1e-9) {
    bad(`${a.name}: must be a multiple of ${c.step}${c.min !== undefined ? ` starting at ${c.min}` : ''}.`);
  }
}

function parseNumber(a: AttributeDefinitionLike, raw: unknown, integer: boolean): number {
  if (typeof raw === 'string' && raw.trim() === '') bad(`${a.name}: a value is required.`);
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (raw === null || raw === undefined || !Number.isFinite(n)) {
    bad(`${a.name}: "${String(raw)}" is not a valid number.`);
  }
  if (integer && !Number.isInteger(n)) bad(`${a.name}: must be a whole number.`);
  if (!integer) {
    const precision = cfg(a).precision;
    if (precision !== undefined && decimalsOf(n) > precision) {
      bad(`${a.name}: at most ${precision} decimal place(s) allowed.`);
    }
  }
  checkNumberBounds(a, n);
  checkStep(a, n);
  return n;
}

function parseText(a: AttributeDefinitionLike, raw: unknown): string {
  if (typeof raw !== 'string') bad(`${a.name}: a text value is required.`);
  const v = raw.trim();
  if (!v) bad(`${a.name}: a value is required.`);
  const c = cfg(a);
  if (c.minLength !== undefined && v.length < c.minLength) {
    bad(`${a.name}: must be at least ${c.minLength} characters.`);
  }
  const hardMax = a.inputType === T.LONG_TEXT ? 10000 : 500;
  const max = Math.min(c.maxLength ?? hardMax, hardMax);
  if (v.length > max) bad(`${a.name}: must be at most ${max} characters.`);
  if (c.pattern && a.inputType === T.SHORT_TEXT) {
    let ok = true;
    try {
      ok = new RegExp(c.pattern).test(v);
    } catch {
      ok = true; // a stored-but-invalid pattern must never block saves
    }
    if (!ok) bad(`${a.name}: "${v}" does not match the required format.`);
  }
  return v;
}

function parseMeasurement(
  a: AttributeDefinitionLike,
  raw: unknown,
): { value: number; unit: string } {
  if (!raw || typeof raw !== 'object') {
    bad(`${a.name}: enter a number and a unit.`);
  }
  const r = raw as { value?: unknown; unit?: unknown };
  const n = parseNumber(a, r.value, false);
  const c = cfg(a);
  const allowed = c.units?.length ? c.units : c.unit ? [c.unit] : [];
  const unit = String(r.unit ?? c.unit ?? '').trim();
  if (!unit) bad(`${a.name}: a unit is required.`);
  const match = allowed.find((u) => normalizeKey(u) === normalizeKey(unit));
  if (allowed.length && !match) {
    bad(`${a.name}: unit "${unit}" is not allowed (use ${allowed.join(', ')}).`);
  }
  return { value: n, unit: match ?? unit };
}

/**
 * Normalizes a value for a FREE-VALUE VARIATION attribute (SHORT_TEXT, NUMBER,
 * DECIMAL, MEASUREMENT). `valueKey` is the canonical identity used in the
 * variation's combinationKey so "128", "128.0" and " 128 " are the same value.
 */
export function normalizeFreeVariationValue(
  a: AttributeDefinitionLike,
  raw: unknown,
): { customValue: string; valueKey: string } {
  switch (a.inputType) {
    case T.SHORT_TEXT: {
      const v = parseText(a, raw);
      return { customValue: v, valueKey: normalizeKey(v) };
    }
    case T.NUMBER: {
      const n = parseNumber(a, raw, true);
      return { customValue: String(n), valueKey: String(n) };
    }
    case T.DECIMAL: {
      const n = parseNumber(a, raw, false);
      return { customValue: String(n), valueKey: String(n) };
    }
    case T.MEASUREMENT: {
      const m = parseMeasurement(a, raw);
      return {
        customValue: `${m.value} ${m.unit}`,
        valueKey: `${m.value}|${normalizeKey(m.unit)}`,
      };
    }
    default:
      return bad(`${a.name}: this input type needs a value from its option list.`);
  }
}

/**
 * Normalizes a value for a SPECIFICATION attribute that is NOT option-based.
 * Returns the JSON stored in ProductAttributeValue.value.
 */
export function normalizeSpecScalarValue(
  a: AttributeDefinitionLike,
  raw: unknown,
): unknown {
  switch (a.inputType) {
    case T.SHORT_TEXT:
    case T.LONG_TEXT:
      return parseText(a, raw);
    case T.NUMBER:
      return parseNumber(a, raw, true);
    case T.DECIMAL:
      return parseNumber(a, raw, false);
    case T.MEASUREMENT:
      return parseMeasurement(a, raw);
    case T.CHECKBOX: {
      if (typeof raw === 'boolean') return raw;
      if (raw === 'true' || raw === 1 || raw === '1') return true;
      if (raw === 'false' || raw === 0 || raw === '0') return false;
      return bad(`${a.name}: must be true or false.`);
    }
    case T.DATE: {
      const v = typeof raw === 'string' ? raw.trim().slice(0, 10) : '';
      if (!isIsoDate(v)) bad(`${a.name}: enter a valid date (YYYY-MM-DD).`);
      const c = cfg(a);
      if (c.minDate && v < c.minDate) bad(`${a.name}: must be on or after ${c.minDate}.`);
      if (c.maxDate && v > c.maxDate) bad(`${a.name}: must be on or before ${c.maxDate}.`);
      return v;
    }
    case T.RANGE: {
      if (!raw || typeof raw !== 'object') bad(`${a.name}: enter a minimum and a maximum.`);
      const r = raw as { from?: unknown; to?: unknown };
      const from = parseNumber(a, r.from, false);
      const to = parseNumber(a, r.to, false);
      if (from > to) bad(`${a.name}: the first value cannot exceed the second.`);
      return { from, to };
    }
    case T.FILE: {
      const v = typeof raw === 'string' ? raw.trim() : '';
      if (!v) bad(`${a.name}: a file is required.`);
      if (v.length > 2048) bad(`${a.name}: file reference is too long.`);
      if (!/^(https?:\/\/|\/)/i.test(v)) {
        bad(`${a.name}: file must be an uploaded file URL.`);
      }
      return v;
    }
    default:
      return bad(`${a.name}: this input type uses its option list.`);
  }
}

/** Does this raw submitted spec value count as "empty / not provided"? */
export function isEmptySpecValue(raw: unknown): boolean {
  if (raw === undefined || raw === null) return true;
  if (typeof raw === 'string') return raw.trim() === '';
  if (typeof raw === 'object') {
    const o = raw as Record<string, unknown>;
    if (Array.isArray(raw)) return raw.length === 0;
    // measurement {value, unit} / range {from, to}
    if ('value' in o) return o.value === undefined || o.value === null || o.value === '';
    if ('from' in o || 'to' in o) {
      return (o.from === undefined || o.from === '' || o.from === null) &&
        (o.to === undefined || o.to === '' || o.to === null);
    }
  }
  return false;
}

/** Human-readable text for a stored spec value (used by the storefront). */
export function formatSpecValue(
  a: AttributeDefinitionLike,
  value: unknown,
): string {
  if (value === null || value === undefined) return '';
  switch (a.inputType) {
    case T.CHECKBOX:
      return value ? 'Yes' : 'No';
    case T.MEASUREMENT: {
      const m = value as { value?: number; unit?: string };
      return `${m.value ?? ''} ${m.unit ?? ''}`.trim();
    }
    case T.RANGE: {
      const r = value as { from?: number; to?: number };
      const unit = cfg(a).unit ? ` ${cfg(a).unit}` : '';
      return `${r.from ?? ''} – ${r.to ?? ''}${unit}`.trim();
    }
    case T.NUMBER:
    case T.DECIMAL: {
      const unit = cfg(a).unit ? ` ${cfg(a).unit}` : '';
      return `${value}${unit}`;
    }
    default:
      return String(value);
  }
}

/** Validates a defaultValue against an attribute definition (non-option types). */
export function validateDefaultValue(
  a: AttributeDefinitionLike,
  raw: unknown,
): unknown {
  if (raw === undefined || raw === null || raw === '') return null;
  if (isOptionType(a.inputType)) return raw; // checked against options by the service
  if (a.inputType === T.FILE) return null; // no default for uploaded files
  return normalizeSpecScalarValue(a, raw);
}

/** Usage rule: variation attributes must be of a variation-capable type. */
export function assertUsageAllowed(
  inputType: AttributeInputType,
  usage: AttributeUsage,
) {
  if (usage === AttributeUsage.VARIATION && !isVariationCapable(inputType)) {
    bad(
      `A ${inputType.replace(/_/g, ' ').toLowerCase()} input cannot be used to create variations. ` +
        'Mark it as a specification attribute, or choose a select, radio, color, swatch, text, number, decimal or measurement input.',
    );
  }
}

/** Canonical combination identity for a variation (see schema.prisma). */
export function buildCombinationKey(
  values: { attributeId: string; valueKey: string }[],
): string | null {
  if (values.length === 0) return null;
  return [...values]
    .sort((x, y) => (x.attributeId < y.attributeId ? -1 : x.attributeId > y.attributeId ? 1 : 0))
    .map((v) => `${v.attributeId}:${v.valueKey}`)
    .join('|');
}

/** "Red / XL" style label from a variation's attribute values. */
export function buildVariantLabel(
  values:
    | {
        customValue?: string | null;
        option?: { label: string } | null;
        attribute?: { name: string; sortOrder?: number } | null;
      }[]
    | null
    | undefined,
): string {
  return [...(values ?? [])]
    .sort(
      (a, b) =>
        (a.attribute?.sortOrder ?? 0) - (b.attribute?.sortOrder ?? 0) ||
        (a.attribute?.name ?? '').localeCompare(b.attribute?.name ?? ''),
    )
    .map((v) => v.option?.label ?? v.customValue ?? '')
    .filter(Boolean)
    .join(' / ');
}
