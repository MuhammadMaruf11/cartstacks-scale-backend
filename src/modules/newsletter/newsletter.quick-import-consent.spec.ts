import { ForbiddenException } from '@nestjs/common';
import { NewsletterController } from './newsletter.controller';

// Jest spec (needs the project's dependencies; the same rules are also covered, without Nest, by
// subscriber-csv/subscriber-csv.engine.test.mjs). Quick Import: ticking "confirm consent" needs newsletter.manage_consent
// on BOTH preview and commit; without consent newsletter.manage_contacts alone is enough.
describe('Quick Import consent permission (Phase 12B audit fix)', () => {
  const rows: any[] = [{ email: 'a@example.com' }];
  const consent = { confirmed: true, note: 'Expo opt-in sheet 2026-10-02' };
  const make = (owned: string[]) => {
    const service: any = { previewImport: jest.fn().mockResolvedValue({ ok: 1 }), commitImport: jest.fn().mockResolvedValue({ ok: 1 }) };
    const permissions: any = { userHasPermission: jest.fn(async (_u: string, k: string) => owned.includes(k)) };
    return { service, controller: new NewsletterController(service, {} as any, permissions) };
  };

  it.each(['previewImport', 'commitImport'] as const)('%s with consent is FORBIDDEN without manage_consent and never reaches the service', async (m) => {
    const { controller, service } = make(['newsletter.manage_contacts']);
    await expect(controller[m]({ rows, consent } as any, 'u1')).rejects.toBeInstanceOf(ForbiddenException);
    expect(service[m]).not.toHaveBeenCalled();
  });

  it.each(['previewImport', 'commitImport'] as const)('%s with consent is allowed with manage_consent', async (m) => {
    const { controller, service } = make(['newsletter.manage_contacts', 'newsletter.manage_consent']);
    await controller[m]({ rows, consent } as any, 'u1');
    expect(service[m]).toHaveBeenCalledWith(rows, consent, ...(m === 'commitImport' ? ['u1'] : []));
  });

  it.each(['previewImport', 'commitImport'] as const)('%s WITHOUT consent needs only manage_contacts (no permission lookup)', async (m) => {
    const { controller, service } = make([]);
    await controller[m]({ rows, consent: { confirmed: false } } as any, 'u1');
    expect(service[m]).toHaveBeenCalled();
  });
});
