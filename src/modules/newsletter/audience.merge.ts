// PURE (no database, no Nest): cross-source recipient merge for combined campaign audiences.
//
// Rules (documented in docs/NEWSLETTER_V1.md):
//  1. One campaign recipient per normalised address (`target`), however many sources contain it.
//  2. SUPPRESSION ALWAYS WINS: if any candidate for the address is suppressed, the address is excluded.
//  3. Otherwise the address is eligible when ANY of its candidates is eligible (each candidate already encodes its own
//     consent basis: opted-in subscriber, manual entry with recorded consent, or an opted-in subscriber matched to a
//     customer/purchaser). Customer status, order history and manual entry are NEVER consent by themselves.
//  4. Attribution is deterministic: the winning source is the first ELIGIBLE candidate in SOURCE_PRECEDENCE order
//     (SUBSCRIBER > MANUAL > CUSTOMER > PURCHASER); for an excluded address, the first candidate in that order.
//  5. Every matching source is preserved in `sources` ({type, ref}); refs are record ids, never addresses.

export type SourceType = 'SUBSCRIBER' | 'MANUAL' | 'CUSTOMER' | 'PURCHASER';
export const SOURCE_PRECEDENCE: readonly SourceType[] = ['SUBSCRIBER', 'MANUAL', 'CUSTOMER', 'PURCHASER'];

export type ExclusionKind = 'suppressed' | 'withdrawn' | 'noConsent' | 'invalid' | 'inactive';

export interface Candidate {
  /** normalised address (e-mail or phone); for an address that is invalid a unique `skipped:<ref>` placeholder */
  target: string;
  email: string | null;
  phone: string | null;
  name: string | null;
  sourceType: SourceType;
  /** record id inside that source (subscriber id, manual id, user id, purchaser key) */
  ref: string | null;
  subscriberId: string | null;
  manualRecipientId: string | null;
  eligible: boolean;
  suppressed?: boolean;
  kind?: ExclusionKind;
  reason?: string;
}

export interface MergedRecipient {
  target: string;
  email: string | null;
  phone: string | null;
  name: string | null;
  sourceType: SourceType;
  sources: Array<{ type: SourceType; ref: string | null }>;
  subscriberId: string | null;
  manualRecipientId: string | null;
  eligible: boolean;
  kind?: ExclusionKind;
  reason?: string;
}

const rank = (t: SourceType) => SOURCE_PRECEDENCE.indexOf(t);
const KIND_ORDER: ExclusionKind[] = ['suppressed', 'withdrawn', 'noConsent', 'inactive', 'invalid'];

export function mergeCandidates(all: Candidate[]): { merged: MergedRecipient[]; duplicates: number } {
  const groups = new Map<string, Candidate[]>();
  for (const c of all) {
    const g = groups.get(c.target);
    if (g) g.push(c);
    else groups.set(c.target, [c]);
  }
  const merged: MergedRecipient[] = [];
  let duplicates = 0;
  for (const group of groups.values()) {
    // stable sort by precedence (ties keep input order => deterministic for a deterministic input)
    const g = group.map((c, i) => ({ c, i })).sort((a, b) => rank(a.c.sourceType) - rank(b.c.sourceType) || a.i - b.i).map((x) => x.c);
    duplicates += g.length - 1;
    const suppressed = g.some((c) => c.suppressed);
    const eligibleOnes = suppressed ? [] : g.filter((c) => c.eligible);
    const winner = eligibleOnes[0] ?? g[0];
    const sources: MergedRecipient['sources'] = [];
    for (const c of g) if (!sources.some((s) => s.type === c.sourceType && s.ref === c.ref)) sources.push({ type: c.sourceType, ref: c.ref });
    const pick = <T>(f: (c: Candidate) => T | null, pool: Candidate[]) => {
      for (const c of pool) {
        const v = f(c);
        if (v !== null && v !== undefined && v !== '') return v;
      }
      return null;
    };
    const pool = eligibleOnes.length ? eligibleOnes : g;
    const base: MergedRecipient = {
      target: winner.target,
      email: pick((c) => c.email, g),
      phone: pick((c) => c.phone, g),
      name: pick((c) => c.name, g),
      sourceType: winner.sourceType,
      sources,
      subscriberId: pick((c) => c.subscriberId, pool),
      manualRecipientId: pick((c) => c.manualRecipientId, pool),
      eligible: eligibleOnes.length > 0,
    };
    if (!base.eligible) {
      // the most serious reason among the candidates, in a fixed order (suppression first)
      const reasons = g.filter((c) => !c.eligible || c.suppressed);
      const best = [...reasons].sort((a, b) => KIND_ORDER.indexOf(a.kind ?? 'noConsent') - KIND_ORDER.indexOf(b.kind ?? 'noConsent'))[0] ?? g[0];
      base.kind = suppressed ? 'suppressed' : (best.kind ?? 'noConsent');
      base.reason = suppressed
        ? (g.find((c) => c.suppressed)?.reason ?? 'Unsubscribed or on the suppression list')
        : (best.reason ?? 'No marketing consent');
    }
    merged.push(base);
  }
  return { merged, duplicates };
}

export interface SourceSummary {
  selected: number;
  eligible: number;
  excluded: number;
}

/** Per-source counts over the CANDIDATES (before the merge), plus exclusion counts by kind over the merged result. */
export function summarize(all: Candidate[], merged: MergedRecipient[], duplicates: number, extraExcluded: Partial<Record<ExclusionKind, number>> = {}) {
  const bySource: Partial<Record<SourceType, SourceSummary>> = {};
  for (const c of all) {
    const s = (bySource[c.sourceType] ??= { selected: 0, eligible: 0, excluded: 0 });
    s.selected++;
    if (c.eligible && !c.suppressed) s.eligible++;
    else s.excluded++;
  }
  const excluded: Record<ExclusionKind, number> = { suppressed: 0, withdrawn: 0, noConsent: 0, invalid: 0, inactive: 0 };
  for (const m of merged) if (!m.eligible) excluded[m.kind ?? 'noConsent']++;
  for (const [k, n] of Object.entries(extraExcluded)) excluded[k as ExclusionKind] += n ?? 0;
  return {
    bySource,
    excluded,
    duplicatesRemoved: duplicates,
    eligible: merged.filter((m) => m.eligible).length,
  };
}
