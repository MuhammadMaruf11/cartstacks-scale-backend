import { mergeCandidates, summarize, type Candidate } from './audience.merge';

const c = (o: Partial<Candidate> & Pick<Candidate, 'target' | 'sourceType'>): Candidate => ({
  email: o.target, phone: null, name: null, ref: `${o.sourceType}-${o.target}`, subscriberId: null, manualRecipientId: null, eligible: true, ...o,
});

describe('cross-source merge', () => {
  it('creates ONE recipient per normalised address and keeps every source reference', () => {
    const { merged, duplicates } = mergeCandidates([
      c({ target: 'a@x.com', sourceType: 'PURCHASER', subscriberId: 's1' }),
      c({ target: 'a@x.com', sourceType: 'SUBSCRIBER', subscriberId: 's1' }),
      c({ target: 'a@x.com', sourceType: 'CUSTOMER', subscriberId: 's1' }),
      c({ target: 'b@x.com', sourceType: 'MANUAL', manualRecipientId: 'm1' }),
    ]);
    expect(merged).toHaveLength(2);
    expect(duplicates).toBe(2);
    const a = merged.find((m) => m.target === 'a@x.com')!;
    expect(a.sourceType).toBe('SUBSCRIBER'); // deterministic precedence, independent of input order
    expect(a.sources.map((s) => s.type)).toEqual(['SUBSCRIBER', 'CUSTOMER', 'PURCHASER']);
  });

  it('attribution does not depend on input order', () => {
    const list = [c({ target: 'a@x.com', sourceType: 'MANUAL', manualRecipientId: 'm' }), c({ target: 'a@x.com', sourceType: 'SUBSCRIBER', subscriberId: 's' })];
    expect(mergeCandidates(list).merged[0].sourceType).toBe('SUBSCRIBER');
    expect(mergeCandidates([...list].reverse()).merged[0].sourceType).toBe('SUBSCRIBER');
  });

  it('is eligible through ANY eligible source and links both consent bases', () => {
    const { merged } = mergeCandidates([
      c({ target: 'a@x.com', sourceType: 'CUSTOMER', eligible: false, kind: 'noConsent', reason: 'No marketing consent (being a customer is not consent)' }),
      c({ target: 'a@x.com', sourceType: 'MANUAL', manualRecipientId: 'm1' }),
    ]);
    expect(merged[0]).toMatchObject({ eligible: true, sourceType: 'MANUAL', manualRecipientId: 'm1' });
    expect(merged[0].sources).toHaveLength(2);
  });

  it('customer / purchaser / manual entry alone are not consent', () => {
    const { merged } = mergeCandidates([
      c({ target: 'cust@x.com', sourceType: 'CUSTOMER', eligible: false, kind: 'noConsent', reason: 'no consent' }),
      c({ target: 'buy@x.com', sourceType: 'PURCHASER', eligible: false, kind: 'noConsent', reason: 'no consent' }),
      c({ target: 'man@x.com', sourceType: 'MANUAL', eligible: false, kind: 'noConsent', reason: 'no consent' }),
    ]);
    expect(merged.every((m) => !m.eligible && m.kind === 'noConsent' && !!m.reason)).toBe(true);
  });

  it('SUPPRESSION ALWAYS WINS, even when another source says eligible', () => {
    const { merged } = mergeCandidates([
      c({ target: 'a@x.com', sourceType: 'SUBSCRIBER', subscriberId: 's1' }),
      c({ target: 'a@x.com', sourceType: 'MANUAL', manualRecipientId: 'm1', eligible: false, suppressed: true, kind: 'suppressed', reason: 'Unsubscribed' }),
    ]);
    expect(merged[0]).toMatchObject({ eligible: false, kind: 'suppressed' });
  });

  it('invalid placeholders never merge with real addresses and are excluded with a reason', () => {
    const { merged } = mergeCandidates([
      c({ target: 'skipped:customer:1', sourceType: 'CUSTOMER', email: null, eligible: false, kind: 'invalid', reason: 'No valid email address' }),
      c({ target: 'skipped:customer:2', sourceType: 'CUSTOMER', email: null, eligible: false, kind: 'invalid', reason: 'No valid email address' }),
    ]);
    expect(merged).toHaveLength(2);
    expect(merged.every((m) => m.kind === 'invalid')).toBe(true);
  });

  it('summarises per source and by exclusion reason', () => {
    const cands = [
      c({ target: 'a@x.com', sourceType: 'SUBSCRIBER' }),
      c({ target: 'a@x.com', sourceType: 'CUSTOMER' }),
      c({ target: 'z@x.com', sourceType: 'CUSTOMER', eligible: false, kind: 'noConsent', reason: 'r' }),
    ];
    const { merged, duplicates } = mergeCandidates(cands);
    const s = summarize(cands, merged, duplicates, { withdrawn: 3 });
    expect(s.eligible).toBe(1);
    expect(s.duplicatesRemoved).toBe(1);
    expect(s.bySource.CUSTOMER).toEqual({ selected: 2, eligible: 1, excluded: 1 });
    expect(s.excluded).toMatchObject({ noConsent: 1, withdrawn: 3 });
  });
});
