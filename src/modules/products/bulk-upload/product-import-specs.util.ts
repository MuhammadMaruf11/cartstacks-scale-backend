/* eslint-disable @typescript-eslint/no-explicit-any */
// PHASE 12A-FIX — the CSV "specAttributes" column: a product's SPECIFICATION attributes (Material, Warranty note …),
// the product-level custom attributes ProductsService.create()/update() already store through ProductAttributesService.
// Pure (no database, no Nest container). Values are validated with the SAME engine functions the product API uses
// (attribute-engine.util), so a value accepted here is a value the API accepts.
import { isOptionType, normalizeSpecScalarValue, SINGLE_OPTION_TYPES } from '../../attributes/attribute-engine.util';
import { escapeListItem, parseBool } from './product-import.util';
import type { AttrDef } from './product-import-attributes.util';

export type SpecDef = AttrDef;

/** A stored specification value row (ProductAttributeValue). */
export interface SpecValueRow {
  attributeId: string;
  optionId?: string | null;
  value?: unknown;
  option?: { label?: string | null } | null;
}

/** A product ↔ attribute link (ProductAttribute) with its definition. */
export interface SpecLinkLike {
  sortOrder?: number | null;
  attribute?: { id: string; name?: string | null; usage?: string | null; inputType: string } | null;
}

export interface ResolvedSpec {
  attributeId: string;
  attributeName: string;
  /** option-based attribute: the chosen option ids */
  optionIds?: string[];
  /** every other attribute: the value in the shape the product API accepts (already normalised) */
  value?: unknown;
  /** comparable identity of the value (see signature helpers) */
  signature: string;
}

const eqi = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** JSON with sorted keys — jsonb does not keep key order, so two equal objects must compare equal. */
export function stableJson(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

export const optionSignature = (ids: string[]): string => `o:${[...new Set(ids)].sort().join(',')}`;
export const scalarSignature = (value: unknown): string => `s:${stableJson(value)}`;

/** attributeId -> signature of the value the product holds now (attributes without a value are absent). */
export function existingSpecSignatures(rows: SpecValueRow[] | null | undefined): Map<string, string> {
  const optionIds = new Map<string, string[]>();
  const scalars = new Map<string, unknown>();
  for (const r of rows ?? []) {
    if (r.optionId) optionIds.set(r.attributeId, [...(optionIds.get(r.attributeId) ?? []), r.optionId]);
    else if (r.value !== null && r.value !== undefined) scalars.set(r.attributeId, r.value);
  }
  const out = new Map<string, string>();
  for (const [id, ids] of optionIds) out.set(id, optionSignature(ids));
  for (const [id, v] of scalars) if (!out.has(id)) out.set(id, scalarSignature(v));
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Export: stored value -> the text the importer reads back
// ---------------------------------------------------------------------------------------------------------------------
export function specScalarToText(inputType: string, value: unknown): string {
  if (value === null || value === undefined) return '';
  switch (inputType) {
    case 'CHECKBOX':
      return value ? 'true' : 'false';
    case 'MEASUREMENT': {
      const m = value as { value?: unknown; unit?: unknown };
      return `${m.value ?? ''} ${m.unit ?? ''}`.trim();
    }
    case 'RANGE': {
      const r = value as { from?: unknown; to?: unknown };
      return `${r.from ?? ''}..${r.to ?? ''}`;
    }
    default:
      return typeof value === 'object' ? JSON.stringify(value) : String(value);
  }
}

/**
 * "Material=Leather; Certifications=DOT|ECE; Weight=1.4 kg" for the product's SPECIFICATION attributes that hold a value.
 * Sorted by the product's own attribute order, then name, so the text is stable. ; | = and \ inside a name or value are
 * escaped with a backslash, so the importer reads exactly what was stored.
 */
export function specAttributesText(links: SpecLinkLike[] | null | undefined, values: SpecValueRow[] | null | undefined): string {
  const rows = values ?? [];
  const parts: { sort: number; name: string; text: string }[] = [];
  for (const l of links ?? []) {
    const a = l.attribute;
    if (!a || a.usage !== 'SPECIFICATION' || !a.name) continue;
    const mine = rows.filter((r) => r.attributeId === a.id);
    let text: string;
    if (isOptionType(a.inputType as any)) {
      text = mine
        .filter((r) => r.optionId && r.option?.label)
        .map((r) => String(r.option!.label))
        .sort((x, y) => x.localeCompare(y))
        .map(escapeListItem)
        .join('|');
    } else {
      const scalar = mine.find((r) => !r.optionId && r.value !== null && r.value !== undefined);
      text = scalar ? escapeListItem(specScalarToText(a.inputType, scalar.value)) : '';
    }
    if (text) parts.push({ sort: l.sortOrder ?? 0, name: a.name, text });
  }
  return parts
    .sort((x, y) => x.sort - y.sort || x.name.localeCompare(y.name))
    .map((p) => `${escapeListItem(p.name)}=${p.text}`)
    .join('; ');
}

// ---------------------------------------------------------------------------------------------------------------------
// Import: text -> validated attribute values
// ---------------------------------------------------------------------------------------------------------------------
function scalarInput(def: SpecDef, text: string): unknown {
  switch (def.inputType) {
    case 'MEASUREMENT': {
      const m = /^(-?\d+(?:\.\d+)?)(?:\s*(\S+))?$/.exec(text.trim());
      return m ? { value: Number(m[1]), unit: m[2] } : text;
    }
    case 'RANGE': {
      const [from, to, ...rest] = text.split('..').map((t) => t.trim());
      return rest.length === 0 && from !== undefined && to !== undefined ? { from, to } : text;
    }
    case 'CHECKBOX': {
      const b = parseBool(text);
      return b === undefined ? text : b;
    }
    default:
      return text;
  }
}

/**
 * Resolves the Name=Value pairs of the specAttributes cell against the real SPECIFICATION attribute definitions.
 * `allow` lists what the product already holds, so an attribute / option that was deactivated later is not rejected
 * for a value the product already has (the same rule ProductAttributesService.plan() applies).
 */
export function resolveSpecAttributes(
  pairs: { name: string; values: string[] }[],
  defs: SpecDef[],
  allow: { attributeIds?: Set<string>; optionIds?: Set<string> } = {},
): { errors: string[]; entries: ResolvedSpec[] } {
  const errors: string[] = [];
  const entries: ResolvedSpec[] = [];
  const usedIds = new Set<string>();
  for (const { name, values } of pairs) {
    const matches = defs.filter((d) => eqi(d.name, name) || (d.code ? eqi(d.code, name) : false));
    if (matches.length === 0) {
      errors.push(`Specification attribute "${name}" was not found (create it under Attributes first; variation attributes belong in variationAttributes)`);
      continue;
    }
    if (matches.length > 1) {
      errors.push(`Specification attribute "${name}" matches more than one attribute — rename one of them`);
      continue;
    }
    const def = matches[0];
    if (usedIds.has(def.id)) {
      errors.push(`"specAttributes" sets "${def.name}" twice`);
      continue;
    }
    usedIds.add(def.id);
    if (!def.isActive && !allow.attributeIds?.has(def.id)) {
      errors.push(`Attribute "${def.name}" is inactive and cannot be added to a product`);
      continue;
    }
    const cfg = (def.config ?? {}) as { minSelections?: number; maxSelections?: number };

    if (isOptionType(def.inputType as any)) {
      const ids: string[] = [];
      let bad = false;
      for (const v of values) {
        const hits = def.options.filter((o) => eqi(o.label, v) || eqi(o.value, v));
        if (hits.length !== 1) {
          const valid = def.options.filter((o) => o.isActive).slice(0, 8).map((o) => o.label).join(', ');
          errors.push(`"${v}" is not a valid option of "${def.name}"${valid ? ` (valid: ${valid}${def.options.length > 8 ? ', …' : ''})` : ''}`);
          bad = true;
          continue;
        }
        if (!hits[0].isActive && !allow.optionIds?.has(hits[0].id)) {
          errors.push(`Option "${hits[0].label}" of "${def.name}" is inactive`);
          bad = true;
          continue;
        }
        if (!ids.includes(hits[0].id)) ids.push(hits[0].id);
      }
      if (bad) continue;
      if ((SINGLE_OPTION_TYPES as string[]).includes(def.inputType) && ids.length > 1) {
        errors.push(`"${def.name}" accepts only one value`);
        continue;
      }
      if (cfg.minSelections !== undefined && ids.length < cfg.minSelections) {
        errors.push(`"${def.name}": choose at least ${cfg.minSelections}`);
        continue;
      }
      if (cfg.maxSelections !== undefined && ids.length > cfg.maxSelections) {
        errors.push(`"${def.name}": choose at most ${cfg.maxSelections}`);
        continue;
      }
      entries.push({ attributeId: def.id, attributeName: def.name, optionIds: ids, signature: optionSignature(ids) });
      continue;
    }

    if (values.length !== 1) {
      errors.push(`"${def.name}" accepts a single value — put a backslash in front of a | that is part of the text`);
      continue;
    }
    try {
      const normalized = normalizeSpecScalarValue(def as any, scalarInput(def, values[0]));
      entries.push({ attributeId: def.id, attributeName: def.name, value: normalized, signature: scalarSignature(normalized) });
    } catch (e: any) {
      const r = e?.getResponse?.();
      const m = typeof r === 'string' ? r : r?.message;
      errors.push(`"${values[0]}" is not valid for "${def.name}": ${Array.isArray(m) ? m.join('; ') : m ?? e?.message}`);
    }
  }
  return { errors, entries };
}
