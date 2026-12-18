// Bangladesh address helpers (pure, framework-free; the SAME file ships in the backend and the frontend).
// Data: ./bd-address.data.ts  (Division > District > Thana/Upazila, stable string ids).
import { BD_DIVISIONS, BD_DISTRICTS, BD_THANAS, BD_ADDRESS_DATA_VERSION } from "./bd-address.data";
import type { BdDivision, BdDistrict, BdThana } from "./bd-address.data";

export type { BdDivision, BdDistrict, BdThana };
export { BD_ADDRESS_DATA_VERSION };

/** What a customer picks. Every id is optional so a half-filled / legacy form can be represented. */
export interface AddressSelection {
  divisionId?: string | null;
  districtId?: string | null;
  thanaId?: string | null;
}

export type CodDeliveryCategory = "INSIDE_DHAKA" | "OUTSIDE_DHAKA";

// These five Dhaka District upazilas are outside Dhaka Metropolitan City.
const OUTSIDE_DHAKA_UPAZILA_IDS = new Set([
  "dhaka.nawabganj", "dhaka.dohar", "dhaka.savar", "dhaka.keraniganj", "dhaka.dhamrai",
]);

const divisionById = new Map(BD_DIVISIONS.map((d) => [d.id, d]));
const districtById = new Map(BD_DISTRICTS.map((d) => [d.id, d]));
const thanaById = new Map(BD_THANAS.map((t) => [t.id, t]));
const districtsByDivision = new Map<string, BdDistrict[]>();
for (const d of BD_DISTRICTS) {
  const list = districtsByDivision.get(d.divisionId) ?? [];
  list.push(d);
  districtsByDivision.set(d.divisionId, list);
}
const thanasByDistrict = new Map<string, BdThana[]>();
for (const t of BD_THANAS) {
  const list = thanasByDistrict.get(t.districtId) ?? [];
  list.push(t);
  thanasByDistrict.set(t.districtId, list);
}

const idOf = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

export const getDivisions = (): readonly BdDivision[] => BD_DIVISIONS;
export const findDivision = (id: unknown) => divisionById.get(idOf(id));
export const findDistrict = (id: unknown) => districtById.get(idOf(id));
export const findThana = (id: unknown) => thanaById.get(idOf(id));
/** Districts of one division (empty for an unknown / empty division id). */
export const getDistrictsByDivision = (divisionId: unknown): readonly BdDistrict[] => districtsByDivision.get(idOf(divisionId)) ?? [];
/** Thanas/upazilas of one district (empty for an unknown / empty district id). */
export const getThanasByDistrict = (districtId: unknown): readonly BdThana[] => thanasByDistrict.get(idOf(districtId)) ?? [];

export interface AddressValidation {
  ok: boolean;
  problems: string[];
}

/**
 * Server-side rule set. A child id is only accepted together with its parent chain, and every parent/child pair is
 * checked against the dataset: a district must belong to the division, a thana to the district. Nothing the client
 * sends is trusted on its own.
 *   requireAll=true   division + district + thana must all be present (checkout)
 *   requireAll=false  empty selection is fine, a partial one must be a valid prefix: division, division+district, or all three
 */
export function validateAddressSelection(sel: AddressSelection | null | undefined, opts: { requireAll?: boolean } = {}): AddressValidation {
  const problems: string[] = [];
  const divisionId = idOf(sel?.divisionId);
  const districtId = idOf(sel?.districtId);
  const thanaId = idOf(sel?.thanaId);
  if (opts.requireAll) {
    if (!divisionId) problems.push("Division is required");
    if (!districtId) problems.push("District is required");
    if (!thanaId) problems.push("Thana/Upazila is required");
  } else {
    if (districtId && !divisionId) problems.push("Division is required when a district is selected");
    if (thanaId && !districtId) problems.push("District is required when a thana/upazila is selected");
  }
  const division = divisionId ? divisionById.get(divisionId) : undefined;
  if (divisionId && !division) problems.push("Division is not a recognised Bangladesh division");
  const district = districtId ? districtById.get(districtId) : undefined;
  if (districtId && !district) problems.push("District is not a recognised Bangladesh district");
  else if (district && division && district.divisionId !== division.id) problems.push("District does not belong to the selected division");
  const thana = thanaId ? thanaById.get(thanaId) : undefined;
  if (thanaId && !thana) problems.push("Thana/Upazila is not recognised");
  else if (thana && district && thana.districtId !== district.id) problems.push("Thana/Upazila does not belong to the selected district");
  return { ok: problems.length === 0, problems };
}

export interface ResolvedAddress {
  divisionId: string;
  division: string;
  districtId: string;
  district: string;
  thanaId: string;
  thana: string;
}

/** Names for a COMPLETE, valid chain; null otherwise (never throws). */
export function resolveAddressSelection(sel: AddressSelection | null | undefined): ResolvedAddress | null {
  if (!validateAddressSelection(sel, { requireAll: true }).ok) return null;
  const division = divisionById.get(idOf(sel?.divisionId))!;
  const district = districtById.get(idOf(sel?.districtId))!;
  const thana = thanaById.get(idOf(sel?.thanaId))!;
  return { divisionId: division.id, division: division.name, districtId: district.id, district: district.name, thanaId: thana.id, thana: thana.name };
}

/**
 * Classify only a complete, parent-validated address.
 * Dhaka District is Inside Dhaka except for its five named upazilas; every
 * other valid Bangladesh address is Outside Dhaka. This is the same rule used
 * by the dynamic delivery-charge records, not a hardcoded delivery price.
 */
export function classifyCodDeliveryCategory(sel: AddressSelection | null | undefined): CodDeliveryCategory | null {
  if (!validateAddressSelection(sel, { requireAll: true }).ok) return null;
  const thana = thanaById.get(idOf(sel?.thanaId));
  if (
    idOf(sel?.divisionId) === "dhaka-division" &&
    idOf(sel?.districtId) === "dhaka" &&
    thana?.districtId === "dhaka" &&
    !OUTSIDE_DHAKA_UPAZILA_IDS.has(thana.id)
  ) return "INSIDE_DHAKA";
  return "OUTSIDE_DHAKA";
}

/**
 * Loads a SAVED selection safely: keeps the longest valid prefix of the chain and reports whether anything had to be
 * dropped. Unknown / stale / mismatched ids never throw and never produce an invalid combination.
 */
export function sanitizeSelection(sel: AddressSelection | null | undefined): { selection: AddressSelection; dropped: boolean } {
  const divisionId = idOf(sel?.divisionId);
  const districtId = idOf(sel?.districtId);
  const thanaId = idOf(sel?.thanaId);
  const given = [divisionId, districtId, thanaId].filter(Boolean).length;
  const out: AddressSelection = {};
  const division = divisionById.get(divisionId);
  if (division) {
    out.divisionId = division.id;
    const district = districtById.get(districtId);
    if (district && district.divisionId === division.id) {
      out.districtId = district.id;
      const thana = thanaById.get(thanaId);
      if (thana && thana.districtId === district.id) out.thanaId = thana.id;
    }
  }
  const kept = Object.values(out).filter(Boolean).length;
  return { selection: out, dropped: kept < given };
}

export type AddressLevel = "division" | "district" | "thana";

/** A parent change clears every dependent level; picking the same value again changes nothing. */
export function applySelectionChange(current: AddressSelection, level: AddressLevel, value: string | null | undefined): AddressSelection {
  const v = idOf(value) || undefined;
  if (level === "division") {
    if (v === (idOf(current.divisionId) || undefined)) return { ...current };
    return { divisionId: v, districtId: undefined, thanaId: undefined };
  }
  if (level === "district") {
    if (v === (idOf(current.districtId) || undefined)) return { ...current };
    return { divisionId: current.divisionId, districtId: v, thanaId: undefined };
  }
  return { divisionId: current.divisionId, districtId: current.districtId, thanaId: v };
}

/** Machine-readable twin of the delivery address stored on an order (Order.shippingAddressSnapshot). */
export function buildOrderAddressSnapshot(sel: AddressSelection | null | undefined, line?: string | null): Record<string, string> | null {
  const r = resolveAddressSelection(sel);
  if (!r) return null;
  const snap: Record<string, string> = {
    source: BD_ADDRESS_DATA_VERSION,
    divisionId: r.divisionId,
    division: r.division,
    districtId: r.districtId,
    district: r.district,
    thanaId: r.thanaId,
    thana: r.thana,
    // `area` is the key older readers already know; it carries the thana/upazila name.
    area: r.thana,
  };
  const l = typeof line === "string" ? line.trim() : "";
  if (l) snap.addressLine = l.slice(0, 500);
  return snap;
}

// ---- name matching (delivery zones are tagged with free-text division/district names by the admin) ----
const ALIASES: Record<string, string> = {
  barisal: "barishal", chittagong: "chattogram", comilla: "cumilla", jessore: "jashore", bogra: "bogura",
  maulvibazar: "moulvibazar", moulvibazar: "moulvibazar", jhalakathi: "jhalokati", jhalokathi: "jhalokati",
  netrakona: "netrokona", laxmipur: "lakshmipur", khagrachari: "khagrachhari", khagrachhari: "khagrachhari",
  chapainawabganj: "chapainawabganj", chapainababganj: "chapainawabganj", nawabganjchapai: "chapainawabganj",
  coxsbazar: "coxsbazar", coxbazar: "coxsbazar", brahmanbaria: "brahmanbaria", munshiganj: "munshiganj", munsiganj: "munshiganj",
};
/** Lower-case letters/digits only, with the common alternative spellings folded onto the official one. */
export function normalizeAreaName(name: unknown): string {
  const k = typeof name === "string" ? name.toLowerCase().replace(/[^a-z0-9]/g, "") : "";
  return ALIASES[k] ?? k;
}
/** Selection names for comparing against zone tags; empty string when nothing is selected. */
export function selectionNames(sel: AddressSelection | null | undefined): { division: string; district: string } {
  return {
    division: normalizeAreaName(findDivision(sel?.divisionId)?.name),
    district: normalizeAreaName(findDistrict(sel?.districtId)?.name),
  };
}
