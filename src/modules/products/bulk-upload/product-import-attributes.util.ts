/* eslint-disable @typescript-eslint/no-explicit-any */
// PHASE 12A — resolves the CSV "variationAttributes" cell (Name=Value; Name=Value) against the real attribute
// definitions, using the SAME normalisation the product form uses (attribute-engine.util). Pure: no database.
import { buildCombinationKey, isOptionType, normalizeFreeVariationValue } from '../../attributes/attribute-engine.util';

export interface AttrDef {
  id: string;
  name: string;
  code?: string | null;
  inputType: string;
  isActive: boolean;
  config?: unknown;
  options: { id: string; label: string; value: string; isActive: boolean }[];
}

export interface ResolvedAttrValue {
  attributeId: string;
  attributeName: string;
  /** option-based attribute */
  optionId?: string;
  /** free-value attribute: the value in the shape the product API accepts */
  value?: unknown;
  valueKey: string;
  /** human readable value, used in messages */
  label: string;
}

const eqi = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** "5 kg" -> { value: 5, unit: 'kg' } for MEASUREMENT attributes; every other free type takes the text as is. */
export function freeInputFor(def: AttrDef, raw: string): unknown {
  if (def.inputType === 'MEASUREMENT') {
    const m = /^(\d+(?:\.\d+)?)\s*(\S+)$/.exec(raw.trim());
    if (m) return { value: Number(m[1]), unit: m[2] };
  }
  return raw;
}

export function resolveVariationAttributes(
  pairs: { name: string; value: string }[],
  defs: AttrDef[],
  allow: { attributeIds?: Set<string>; optionIds?: Set<string> } = {},
): { errors: string[]; values: ResolvedAttrValue[]; combinationKey: string | null } {
  const errors: string[] = [];
  const values: ResolvedAttrValue[] = [];
  for (const { name, value } of pairs) {
    const matches = defs.filter((d) => eqi(d.name, name) || (d.code ? eqi(d.code, name) : false));
    if (matches.length === 0) {
      errors.push(`Attribute "${name}" was not found among the variation attributes (create it under Attributes first)`);
      continue;
    }
    if (matches.length > 1) {
      errors.push(`Attribute "${name}" matches more than one attribute — rename one of them`);
      continue;
    }
    const def = matches[0];
    if (!def.isActive && !allow.attributeIds?.has(def.id)) {
      errors.push(`Attribute "${def.name}" is inactive and cannot be used for new values`);
      continue;
    }
    if (isOptionType(def.inputType as any)) {
      const hits = def.options.filter((o) => eqi(o.label, value) || eqi(o.value, value));
      if (hits.length !== 1) {
        const valid = def.options.filter((o) => o.isActive).slice(0, 8).map((o) => o.label).join(', ');
        errors.push(`"${value}" is not a valid option of "${def.name}"${valid ? ` (valid: ${valid}${def.options.length > 8 ? ', …' : ''})` : ''}`);
        continue;
      }
      const opt = hits[0];
      if (!opt.isActive && !allow.optionIds?.has(opt.id)) {
        errors.push(`Option "${opt.label}" of "${def.name}" is inactive`);
        continue;
      }
      values.push({ attributeId: def.id, attributeName: def.name, optionId: opt.id, valueKey: opt.id, label: opt.label });
    } else {
      try {
        const input = freeInputFor(def, value);
        const n = normalizeFreeVariationValue(def as any, input);
        values.push({ attributeId: def.id, attributeName: def.name, value: input, valueKey: n.valueKey, label: n.customValue });
      } catch (e: any) {
        const r = e?.getResponse?.();
        const m = typeof r === 'string' ? r : r?.message;
        errors.push(`"${value}" is not valid for "${def.name}": ${Array.isArray(m) ? m.join('; ') : m ?? e?.message}`);
      }
    }
  }
  return { errors, values, combinationKey: errors.length ? null : buildCombinationKey(values) };
}

/** The shape ProductsService.create()/update() takes for one variation's attribute values. */
export const toVariationInput = (v: ResolvedAttrValue) =>
  v.optionId ? { attributeId: v.attributeId, optionId: v.optionId } : { attributeId: v.attributeId, value: v.value };
