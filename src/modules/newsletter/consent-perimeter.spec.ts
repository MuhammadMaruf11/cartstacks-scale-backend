// Static guards over the SOURCE TREE (they read files, they do not run the app). They exist so that nobody can add
// a second code path that grants marketing consent, and so that a future store-scoped admin model forces this
// module to be revisited instead of silently leaking another shop's contacts.
import * as fs from 'fs';
import * as path from 'path';

const ROOT = process.env.BACKEND_ROOT ?? path.resolve(__dirname, '../../..');
const SRC = path.join(ROOT, 'src');

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.ts') && !e.name.endsWith('.spec.ts')) out.push(p);
  }
  return out;
}
const rel = (p: string) => path.relative(SRC, p).split(path.sep).join('/');
const files = walk(SRC);
const read = (p: string) => fs.readFileSync(p, 'utf8');

describe('consent perimeter (who may grant or change marketing consent)', () => {
  it('only the consent, newsletter and subscribers services mention consentStatus = OPTED_IN (the writers and the audience filter)', () => {
    const writers = files.filter((f) => /consentStatus:\s*['"]OPTED_IN['"]/.test(read(f))).map(rel).sort();
    expect(writers).toEqual([
      'modules/newsletter/manual-recipients.service.ts',
      'modules/newsletter/marketing-consent.service.ts',
      'modules/newsletter/newsletter.service.ts',
      'modules/subscribers/subscribers.service.ts',
    ]);
  });

  it('orders, checkout, auth, users, accounting and products never touch contacts or opt-outs', () => {
    const offenders = files
      .filter((f) => /^modules\/(orders|auth|users|accounting|products|stores|reviews|wishlist|payments|checkout)\//.test(rel(f)))
      .filter((f) => /\.subscriber\b|marketingSuppression|MarketingConsentService/.test(read(f)))
      .map(rel);
    expect(offenders).toEqual([]);
  });

  it('only newsletter and subscribers code writes to the subscribers table', () => {
    const writers = files.filter((f) => /\.subscriber\s*\.\s*(create|createMany|update|updateMany|upsert|delete|deleteMany)\s*\(/.test(read(f))).map(rel).sort();
    expect(writers).toEqual([
      'modules/newsletter/marketing-consent.service.ts',
      'modules/newsletter/newsletter.dispatcher.ts', // per-channel delivery status only
      'modules/newsletter/newsletter.service.ts',
      'modules/subscribers/subscribers.service.ts',
    ]);
  });

  it('the dispatcher never touches consent fields (it only records delivery status)', () => {
    const d = read(path.join(SRC, 'modules/newsletter/newsletter.dispatcher.ts'));
    expect(d).not.toMatch(/consentStatus:\s*['"](OPTED_IN|NONE|WITHDRAWN)['"]\s*[,}]\s*[\r\n]*\s*(consentAt|data)/);
    expect(d).not.toContain('consentAt');
  });
});

describe('multi-shop architecture guard', () => {
  const schema = fs.readFileSync(path.join(ROOT, 'prisma/schema.prisma'), 'utf8');
  const model = (name: string) => (schema.match(new RegExp(`^model ${name} \\{[\\s\\S]*?^\\}`, 'm')) ?? [''])[0];

  it('admin / staff / RBAC models are global (no store column). If this fails, store-scoped admins were introduced: the newsletter module (contacts, campaigns, audiences, suppressions) MUST then be scoped per shop before release', () => {
    for (const m of ['User', 'RbacRole', 'RbacUserRole', 'RbacPermission', 'RbacRolePermission']) {
      const body = model(m);
      expect(body.length).toBeGreaterThan(20); // the model exists
      expect(body).not.toMatch(/\b(storeId|shopId|stores)\b/);
    }
  });

  it('newsletter data is platform-wide today, consistently (no half-scoped table)', () => {
    for (const m of ['Subscriber', 'NewsletterCampaign', 'NewsletterRecipient', 'MarketingSuppression']) {
      const body = model(m);
      expect(body.length).toBeGreaterThan(20);
      expect(body).not.toMatch(/\bstoreId\b/);
    }
  });

  it('the shop-aware parts stay shop-aware: orders carry the shop, so purchasers can be filtered by it', () => {
    expect(model('Order')).toMatch(/storeId\s+String\?/);
  });
});
