// Static contract test (reads controller/catalog/migration SOURCE; no database, no Nest bootstrap): every admin
// newsletter route carries a granular permission, public unsubscribe stays public, and the catalog, the migration
// and the defaults agree. Runtime guard behaviour is covered by the existing PermissionsGuard/PermissionsService specs.
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';

const root = join(__dirname, '../../..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');
const KEYS = [
  'newsletter.view', 'newsletter.manage_contacts', 'newsletter.manage_manual_recipients', 'newsletter.manage_campaigns',
  'newsletter.send', 'newsletter.manage_consent', 'newsletter.view_audit', 'newsletter.manage_providers',
];

/** [verb decorator line, following lines up to the method signature] blocks of a controller. */
function routes(src: string): { route: string; perms: string[] }[] {
  const lines = src.split('\n');
  const out: { route: string; perms: string[] }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^\s*@(Get|Post|Patch|Put|Delete|Sse)\(([^)]*)\)/);
    if (!m) continue;
    const block: string[] = [];
    for (let j = i - 6; j <= i + 4 && j < lines.length; j++) if (j >= 0) block.push(lines[j]);
    // only decorators that belong to this method: stop at the previous method body end
    const start = (() => { let k = i; while (k > 0 && /^\s*(@|\/\/)/.test(lines[k - 1])) k--; return k; })();
    let end = i; while (end + 1 < lines.length && /^\s*@/.test(lines[end + 1])) end++;
    const own = lines.slice(start, end + 1).join('\n');
    out.push({ route: `${m[1]} ${m[2]}`, perms: [...own.matchAll(/@Require(?:All)?Permissions\(([^)]*)\)/g)].flatMap((x) => [...x[1].matchAll(/'([^']+)'/g)].map((y) => y[1])) });
  }
  return out;
}

describe('newsletter granular RBAC', () => {
  const ctl = read('src/modules/newsletter/newsletter.controller.ts');

  it('every admin newsletter route requires at least one newsletter.* permission', () => {
    const rs = routes(ctl);
    expect(rs.length).toBeGreaterThanOrEqual(24);
    for (const r of rs) {
      expect(r.perms.length).toBeGreaterThan(0);
      for (const p of r.perms) expect(KEYS).toContain(p);
    }
  });

  it('keeps the legacy ADMIN/SUPER_ADMIN account tier on the controller (permissions are added, not substituted)', () => {
    expect(ctl).toContain('@Roles(Role.SUPER_ADMIN, Role.ADMIN)');
  });

  it('sending actions need newsletter.send alone; composing alone cannot queue a send', () => {
    const rs = routes(ctl);
    for (const name of ["Post 'campaigns'", "Post 'campaigns/:id/pause'", "Post 'campaigns/:id/resume'", "Post 'campaigns/:id/retry-failed'"]) {
      const r = rs.find((x) => x.route === name.replace(' ', ' '));
      expect(r?.perms).toEqual(['newsletter.send']);
    }
  });

  it('consent decisions and suppressions need newsletter.manage_consent', () => {
    const rs = routes(ctl);
    for (const name of ["Post 'contacts/legacy/confirm'", "Post 'contacts/:id/consent'", "Post 'contacts/:id/withdraw'", "Get 'suppressions'"]) {
      expect(rs.find((x) => x.route === name)?.perms).toEqual(['newsletter.manage_consent']);
    }
  });

  it('provider diagnostics/tests need newsletter.manage_providers', () => {
    const rs = routes(ctl);
    expect(rs.find((x) => x.route === "Get 'providers/status'")?.perms).toEqual(['newsletter.manage_providers']);
    expect(rs.find((x) => x.route === "Post 'providers/:channel/test'")?.perms).toEqual(['newsletter.manage_providers']);
  });

  it('legacy /subscribers admin routes carry newsletter.manage_contacts; the public signup stays public', () => {
    const src = read('src/modules/subscribers/subscribers.controller.ts');
    const rs = routes(src);
    expect(rs.length).toBe(5);
    expect(rs.filter((r) => r.perms.length === 0).map((r) => r.route)).toEqual(['Post ']); // the @Public() signup only
    expect(src).toMatch(/@Public\(\)\s*@Post\(\)/);
    for (const r of rs.filter((x) => x.perms.length)) expect(r.perms).toEqual(['newsletter.manage_contacts']);
  });

  it('public unsubscribe endpoints stay public', () => {
    const src = read('src/modules/newsletter/unsubscribe.controller.ts');
    expect(src).toContain('@Public()');
    expect(src).not.toContain('@RequirePermissions');
  });

  it('catalog, migration and default admin role agree on the same eight keys', () => {
    const cat = read('src/modules/rbac/permission-catalog.ts');
    const dir = readdirSync(join(root, 'prisma/migrations')).find((d) => d.endsWith('_newsletter_granular_permissions'))!;
    const sql = read(`prisma/migrations/${dir}/migration.sql`);
    for (const k of KEYS) {
      expect(cat).toContain(`key: '${k}'`);
      expect(sql).toContain(`'${k}'`);
    }
    expect(sql).toContain('ON CONFLICT ("key") DO NOTHING');
    expect(sql).toContain('ON CONFLICT ("roleId", "permissionId") DO NOTHING');
    expect(sql).toMatch(/IN \('super-admin', 'admin'\)/);
    // only statements count: strip comments and string literals first (descriptions legitimately contain the word "delete")
    const code = sql.replace(/--.*$/gm, '').replace(/'[^']*'/g, "''");
    expect(code).not.toMatch(/\b(DELETE\s+FROM|DROP|TRUNCATE|ALTER)\b/i);
    expect(code).not.toMatch(/\bUPDATE\b/i);
  });
});

describe('newsletter V1 new controllers', () => {
  const files = ['manual-recipients.controller.ts', 'newsletter-events.controller.ts'];
  for (const f of files) {
    it(`${f}: every route has a newsletter.* permission and the ADMIN tier`, () => {
      const src = read(`src/modules/newsletter/${f}`);
      const rs = routes(src);
      expect(rs.length).toBeGreaterThan(0);
      for (const r of rs) {
        expect(r.perms.length).toBeGreaterThan(0);
        for (const p of r.perms) expect(KEYS).toContain(p);
      }
      expect(src).toContain('@Roles(Role.SUPER_ADMIN, Role.ADMIN)');
      expect(src).not.toContain('@Public');
    });
  }

  it('manual recipients: managing needs manage_manual_recipients; consent needs manage_consent; history needs view_audit', () => {
    const rs = routes(read('src/modules/newsletter/manual-recipients.controller.ts'));
    const by = (route: string) => rs.find((r) => r.route === route)?.perms;
    expect(by("Get ")).toEqual(['newsletter.manage_manual_recipients']);
    expect(by("Post 'bulk'")).toEqual(['newsletter.manage_manual_recipients']);
    expect(by("Post ':id/consent'")).toEqual(['newsletter.manage_consent']);
    expect(by("Post ':id/withdraw'")).toEqual(['newsletter.manage_consent']);
    expect(by("Get ':id/history'")).toEqual(['newsletter.view_audit']);
  });

  it('SSE needs newsletter.view; recipient history/recovery needs newsletter.view_audit; no token in the URL', () => {
    const src = read('src/modules/newsletter/newsletter-events.controller.ts');
    const rs = routes(src);
    expect(rs.find((r) => r.route === "Sse 'campaigns/:id/events'")?.perms).toEqual(['newsletter.view']);
    expect(rs.find((r) => r.route === "Get 'campaigns/:id/history'")?.perms).toEqual(['newsletter.view_audit']);
    expect(src).not.toMatch(/@Query\('(token|access_token)'/);
  });

  it('customers search needs manage_campaigns; the recipients list never selects claimToken', () => {
    const rs = routes(read('src/modules/newsletter/newsletter.controller.ts'));
    expect(rs.find((r) => r.route === "Get 'customers'")?.perms).toEqual(['newsletter.manage_campaigns']);
    const svc = read('src/modules/newsletter/newsletter.service.ts');
    const sel = svc.slice(svc.indexOf('RECIPIENT_SELECT'), svc.indexOf('} as const; // NOTE'));
    expect(sel).not.toContain('claimToken');
  });
});

describe('unknown-outcome resolution RBAC (source contract)', () => {
  const ctl = read('src/modules/newsletter/newsletter.controller.ts');
  it('resolve-unknown requires BOTH newsletter.view_audit AND newsletter.send (all-of decorator, not any-of)', () => {
    const i = ctl.indexOf("@Post('campaigns/:id/recipients/:recipientId/resolve-unknown')");
    expect(i).toBeGreaterThan(0);
    const block = ctl.slice(Math.max(0, i - 200), i + 200);
    expect(block).toContain("@RequireAllPermissions('newsletter.view_audit', 'newsletter.send')");
    expect(block).not.toContain('@RequirePermissions(');
    expect(ctl).toContain("@CurrentUser('id') adminId");
  });
  it('bulk retry never accepts includeUnknown over HTTP and passes the acting admin', () => {
    const i = ctl.indexOf("@Post('campaigns/:id/retry-failed')");
    const block = ctl.slice(i, i + 400);
    expect(block).not.toContain('includeUnknown');
    expect(block).toContain('this.service.retryFailed(id, false, adminId');
  });
});
