/* eslint-disable @typescript-eslint/no-explicit-any */
import { BadRequestException, ConflictException } from '@nestjs/common';
import { createFakePrisma } from '../../../test/helpers/fake-prisma';
import { ManualRecipientsService, splitEmails } from './manual-recipients.service';

function setup(suppressed: string[] = []) {
  const prisma = createFakePrisma();
  const consent: any = { suppressedSet: async (_c: string, keys: string[]) => new Set(keys.filter((k) => suppressed.includes(k))) };
  const audit: any = { record: jest.fn(async () => undefined) };
  return { prisma, audit, svc: new ManualRecipientsService(prisma as any, consent, audit) };
}

describe('Manual Bulk Email recipients', () => {
  it('splits free text on whitespace, commas and semicolons', () => {
    expect(splitEmails('a@x.com, b@y.com;c@z.com\nd@w.com')).toEqual(['a@x.com', 'b@y.com', 'c@z.com', 'd@w.com']);
  });

  it('adding an address is NOT consent: it starts as NONE and is shown as ineligible with a reason', async () => {
    const { svc, prisma } = setup();
    const r: any = await svc.create({ email: ' Bob@Example.COM ' } as any, 'admin-1');
    expect(r.consentStatus).toBe('NONE');
    expect(r.eligible).toBe(false);
    expect(r.ineligibleReason).toMatch(/not consent/);
    expect(prisma.newsletterManualRecipient.rows[0].normalizedEmail).toBe('bob@example.com');
    // never written to the subscriber table
    expect(prisma.subscriber.rows).toHaveLength(0);
  });

  it('rejects invalid addresses and duplicates (case-insensitive)', async () => {
    const { svc } = setup();
    await expect(svc.create({ email: 'nope' } as any)).rejects.toBeInstanceOf(BadRequestException);
    await svc.create({ email: 'a@x.com' } as any);
    await expect(svc.create({ email: 'A@X.com' } as any)).rejects.toBeInstanceOf(ConflictException);
  });

  it('bulk add reports invalid, duplicate-in-input and already-existing entries instead of dropping them', async () => {
    const { svc, prisma } = setup();
    await svc.create({ email: 'old@x.com' } as any);
    const res = await svc.bulkCreate({ text: 'new@x.com, NEW@x.com, bad, old@x.com; ok@y.com' } as any, 'admin-1');
    expect(res).toMatchObject({ total: 5, created: 2, invalid: ['bad'], duplicatesInInput: ['new@x.com'], alreadyExisting: ['old@x.com'] });
    expect(prisma.newsletterManualRecipient.rows).toHaveLength(3);
  });

  it('consent needs evidence, is refused for suppressed addresses, and re-consent is explicit', async () => {
    const { svc } = setup(['s@x.com']);
    const a: any = await svc.create({ email: 'a@x.com' } as any);
    const ok: any = await svc.recordConsent(a.id, { note: 'Signed paper form, trade show 2026' } as any, 'admin-1');
    expect(ok).toMatchObject({ consentStatus: 'OPTED_IN', eligible: true, consentRecordedById: 'admin-1' });
    await svc.withdraw(a.id, 'admin-1');
    await expect(svc.recordConsent(a.id, { note: 'asked again by phone' } as any)).rejects.toBeInstanceOf(BadRequestException);
    expect(await svc.recordConsent(a.id, { note: 'asked again by phone', reconsent: true } as any)).toMatchObject({ consentStatus: 'OPTED_IN' });
    const s: any = await svc.create({ email: 's@x.com' } as any);
    await expect(svc.recordConsent(s.id, { note: 'consent on paper form' } as any)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('suppression wins over recorded consent in the listing', async () => {
    const { svc, prisma } = setup(['a@x.com']);
    const a: any = await svc.create({ email: 'a@x.com' } as any);
    prisma.newsletterManualRecipient.rows[0].consentStatus = 'OPTED_IN';
    const list: any = await svc.list({} as any);
    expect(list.data[0]).toMatchObject({ id: a.id, suppressed: true, eligible: false });
  });

  it('changing the address resets consent (no inheritance) and every change is audited', async () => {
    const { svc, audit } = setup();
    const a: any = await svc.create({ email: 'a@x.com' } as any, 'admin-1');
    await svc.recordConsent(a.id, { note: 'consent on paper form' } as any, 'admin-1');
    const u: any = await svc.update(a.id, { email: 'new@x.com' } as any, 'admin-1');
    expect(u).toMatchObject({ consentStatus: 'NONE', consentAt: null, eligible: false });
    const actions = audit.record.mock.calls.map((c: any[]) => c[0].action);
    expect(actions).toEqual(expect.arrayContaining(['newsletter.manual_recipient.create', 'newsletter.manual_recipient.consent', 'newsletter.manual_recipient.update']));
    expect(audit.record.mock.calls.every((c: any[]) => c[0].actorId === 'admin-1')).toBe(true);
  });

  it('delete removes the entry only (the address stays suppressed elsewhere)', async () => {
    const { svc, prisma } = setup();
    const a: any = await svc.create({ email: 'a@x.com' } as any);
    await svc.remove(a.id, 'admin-1');
    expect(prisma.newsletterManualRecipient.rows).toHaveLength(0);
  });
});

describe('Manual recipients CSV import (preview + commit)', () => {
  const rows = [
    { email: 'new1@x.com', name: 'One' },
    { email: 'NEW1@x.com' },                 // duplicate of row 2 (case-insensitive)
    { email: 'not-an-email' },               // invalid
    { name: 'No address' },                  // missing email
    { email: 'have@x.com' },                 // already a manual recipient
    { email: 'gone@x.com' },                 // previously unsubscribed
    { email: 'new2@x.com', notes: 'vip' },
  ];

  it('preview reports row-level results with spreadsheet row numbers and writes nothing', async () => {
    const { svc, prisma } = setup(['gone@x.com']);
    await svc.create({ email: 'have@x.com' } as any, 'admin-1');
    const before = prisma.newsletterManualRecipient.rows.length;
    const p = await svc.importPreview(rows);
    expect(prisma.newsletterManualRecipient.rows).toHaveLength(before);
    expect(p.summary).toEqual({ total: 7, willImport: 3, invalid: 2, duplicatesInFile: 1, alreadyExisting: 1, suppressed: 1 });
    expect(p.rows.map((r) => r.row)).toEqual([2, 3, 4, 5, 6, 7, 8]);
    expect(p.rows[2].errors).toEqual(['Invalid email']);
    expect(p.rows[3].errors).toEqual(['Missing email']);
    expect(p.rows[1].duplicateInFile).toBe(true);
    expect(p.rows[4].existing).toBe(true);
    expect(p.rows[5].suppressed).toBe(true);
    expect(p.consentNote).toMatch(/without marketing consent/i);
  });

  it('commit imports only valid new rows, as consentStatus NONE (a file is not consent), and reports every count', async () => {
    const { svc, prisma, audit } = setup(['gone@x.com']);
    await svc.create({ email: 'have@x.com' } as any, 'admin-1');
    const res = await svc.importCommit(rows, 'Expo list', 'admin-7');
    expect(res).toMatchObject({ total: 7, imported: 3, invalid: 2, duplicatesInFile: 1, alreadyExisting: 1, skippedConcurrent: 0, skipped: 4 });
    const added = prisma.newsletterManualRecipient.rows.filter((r: any) => r.email !== 'have@x.com');
    expect(added.map((r: any) => r.normalizedEmail).sort()).toEqual(['gone@x.com', 'new1@x.com', 'new2@x.com']);
    for (const r of added) expect(r).toMatchObject({ consentStatus: 'NONE', consentAt: null, sourceLabel: 'Expo list', createdById: 'admin-7' });
    expect(added.find((r: any) => r.normalizedEmail === 'new2@x.com')).toMatchObject({ notes: 'vip' });
    expect((audit.record.mock.calls as any[]).some((c) => c[0].action === 'newsletter.manual_recipient.csv_import' && c[0].actorId === 'admin-7' && c[0].after.imported === 3)).toBe(true);
  });

  it('an imported address is NOT eligible for marketing until consent evidence is recorded; an unsubscribed one stays excluded even with consent', async () => {
    const { svc } = setup(['gone@x.com']);
    await svc.importCommit([{ email: 'a@x.com' }, { email: 'gone@x.com' }], undefined, 'admin-1');
    const list: any = await svc.list({} as any);
    const a = list.data.find((r: any) => r.email === 'a@x.com');
    expect(a.consentStatus).toBe('NONE');
    expect(a.eligible).toBe(false);
    const gone = list.data.find((r: any) => r.email === 'gone@x.com');
    expect(gone.suppressed).toBe(true);
  });

  it('re-importing the same file adds nothing (idempotent) and an empty file is refused', async () => {
    const { svc, prisma } = setup();
    await svc.importCommit([{ email: 'a@x.com' }], undefined, 'admin-1');
    const again = await svc.importCommit([{ email: 'a@x.com' }], undefined, 'admin-1');
    expect(again).toMatchObject({ imported: 0, alreadyExisting: 1 });
    expect(prisma.newsletterManualRecipient.rows).toHaveLength(1);
    await expect(svc.importPreview([])).rejects.toMatchObject({ status: 400 });
    await expect(svc.importCommit([], undefined)).rejects.toMatchObject({ status: 400 });
  });

  it('existing manual-recipient edit and delete keep working after an import', async () => {
    const { svc, prisma } = setup();
    await svc.importCommit([{ email: 'a@x.com' }], undefined, 'admin-1');
    const id = prisma.newsletterManualRecipient.rows[0].id;
    await svc.update(id, { name: 'Edited' } as any, 'admin-1');
    expect(prisma.newsletterManualRecipient.rows[0].name).toBe('Edited');
    await svc.remove(id, 'admin-1');
    expect(prisma.newsletterManualRecipient.rows).toHaveLength(0);
  });
});
