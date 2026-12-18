// MINI PHASE 12: saved Bangladesh address on the customer profile (pure; unit-tested without Nest/Prisma).
import { validateAddressSelection } from '../../common/bd-address/bd-address.util';

export interface StoredSelection {
  addressDivisionId?: string | null;
  addressDistrictId?: string | null;
  addressThanaId?: string | null;
}

const KEYS = ['addressDivisionId', 'addressDistrictId', 'addressThanaId'] as const;

const clean = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

/**
 * Decides what to write for the three structured columns.
 *  - none of the three keys in the patch  -> `data: {}` (the stored values, and every legacy profile, stay untouched)
 *  - any key present                      -> the patch is merged over the stored values (an omitted key keeps its stored
 *                                            value, null / "" clears it), the merged chain is validated against the dataset
 *                                            and ALL three columns are written together, so a half-updated or mismatched
 *                                            chain can never be persisted.
 * Division/district/thana are optional on the profile, so an empty selection is valid; a partial one must be a valid prefix.
 */
export function planProfileAddressUpdate(
  stored: StoredSelection | null | undefined,
  patch: StoredSelection,
): { data: Record<string, string | null>; problems: string[] } {
  const touched = KEYS.some((k) => patch[k] !== undefined);
  if (!touched) return { data: {}, problems: [] };
  const merged = {} as Record<(typeof KEYS)[number], string | null>;
  for (const k of KEYS) merged[k] = patch[k] !== undefined ? clean(patch[k]) : clean(stored?.[k]);
  const check = validateAddressSelection(
    { divisionId: merged.addressDivisionId, districtId: merged.addressDistrictId, thanaId: merged.addressThanaId },
    { requireAll: false },
  );
  if (!check.ok) return { data: {}, problems: check.problems };
  return { data: { ...merged }, problems: [] };
}
