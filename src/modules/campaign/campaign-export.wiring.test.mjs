// PHASE 06A — source-level wiring checks for the parts that need Nest / Prisma to execute (the behaviour itself is covered by
// campaign-export.core.test.mjs). Run: npm run test:campaign-export
// These read the real controller / service source; they prove the decorators and the shared filter are in place, NOT that a
// request was served (no Nest / database in this suite — see the delivery notes).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PERMISSION_CATALOG, DEFAULT_ROLE_PERMISSIONS } from "../rbac/permission-catalog.ts";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const controller = read("./campaign.controller.ts");
const service = read("./campaign.service.ts");
const schema = read("../../../prisma/schema.prisma");

/** The decorator block + signature of one controller handler, found by its @Get/@Post line. */
function handler(route) {
  const i = controller.indexOf(route);
  assert.ok(i >= 0, `${route} exists`);
  const start = controller.lastIndexOf("\n\n", i);
  const end = controller.indexOf("\n  }\n", i);
  return controller.slice(start, end);
}

test("[permission] GET /campaigns/export needs the admin tier AND campaigns.view, and is never public", () => {
  const h = handler("@Get('export')");
  assert.match(h, /@Roles\(Role\.SUPER_ADMIN, Role\.ADMIN\)/);
  assert.match(h, /@RequirePermissions\('campaigns\.view'\)/);
  assert.ok(!/@Public\(\)/.test(h), "export must not be public");
  assert.match(h, /@ApiBearerAuth\(\)/);
  // the permission it names is a real catalog entry, so the guard can actually grant it
  assert.ok(PERMISSION_CATALOG.some((p) => p.key === "campaigns.view"));
  assert.ok(DEFAULT_ROLE_PERMISSIONS.admin.includes("campaigns.view"));
});

test("[permission] the export is no wider than the admin list it mirrors (same Roles) and only the two public routes are @Public", () => {
  const list = handler("@Get()");
  assert.match(list, /@Roles\(Role\.SUPER_ADMIN, Role\.ADMIN\)/);
  const publicRoutes = [...controller.matchAll(/@Public\(\)\s*@Get\('([^']+)'\)/g)].map((m) => m[1]).sort();
  assert.deepEqual(publicRoutes, ["active", "active/products"]);
});

test("[route] 'export' is declared before ':id' so it is not swallowed as a campaign id", () => {
  assert.ok(controller.indexOf("@Get('export')") > 0);
  assert.ok(controller.indexOf("@Get('export')") < controller.indexOf("@Get(':id')"));
});

test("[response] the file is a UTF-8 CSV attachment sent with @Res (no { success, data } envelope), not cached", () => {
  const h = handler("@Get('export')");
  assert.match(h, /@Res\(\) res: Response/);
  assert.match(h, /'Content-Type': 'text\/csv; charset=utf-8'/);
  assert.match(h, /'Content-Disposition': `attachment; filename="\$\{f\.fileName\}"`/);
  assert.match(h, /'Cache-Control': 'no-store'/);
  assert.match(h, /Access-Control-Expose-Headers': 'Content-Disposition, X-Export-Rows'/);
  assert.match(h, /res\.send\(f\.csv\)/);
  assert.match(h, /this\.service\.exportCsv\(\{ search, status \}, actorId\)/);
});

test("[filters] the list and the export share ONE filter definition and ONE status rule", () => {
  assert.equal((service.match(/buildCampaignWhere\(normalizeCampaignFilters\(/g) || []).length, 1, "single where builder call site (listWhere)");
  assert.match(service, /const where = this\.listWhere\(params\)/); // findAll
  assert.match(service, /runCampaignExport\(/);                      // export goes through the same core + builder
  assert.match(service, /return deriveCampaignStatus\(campaign, new Date\(\)\)/);
  assert.ok(!/if \(now < campaign\.startsAt\)/.test(service), "no second copy of the status rule in the service");
  // findAll with no filters is unchanged in shape
  assert.match(service, /meta: \{ total, page, limit, totalPages: Math\.ceil\(total \/ limit\) \}/);
});

test("[errors] service maps export / filter errors to HTTP 400 and lets real failures through", () => {
  // 06B: remove() (the delete flow) has its own error mapping, so this 06A check is scoped to the code BEFORE it.
  const s = service.slice(0, service.indexOf("async remove(id: string)"));
  assert.equal((s.match(/e instanceof CampaignExportError/g) || []).length, 2);
  assert.equal((s.match(/throw new BadRequestException\(e\.message\)/g) || []).length, 2);
  assert.equal((s.match(/throw e;/g) || []).length, 2);
});

test("[scope] no schema change; the export is read-only and touches no other table", () => {
  const body = service.slice(service.indexOf("async exportCsv("), service.indexOf("async findOne("));
  assert.ok(!/\.(create|update|upsert|delete|deleteMany|createMany|updateMany)\(/.test(body), "export performs no writes");
  assert.ok(!/prisma\.(order|orderItem|user|customer|newsletter|subscriber|visitor)/i.test(body));
  const model = schema.slice(schema.indexOf("model Campaign {"), schema.indexOf("model CampaignProduct {"));
  assert.ok(!/\b(type|audience|target)\b\s+\w+/i.test(model.replace(/\/\/.*$/gm, "")), "Campaign has no type/audience/target field to export");
  const core = read("./campaign-export.core.ts");
  assert.ok(!/@nestjs|@prisma\/client|PrismaService/.test(core.replace(/\/\/.*$/gm, "")), "core stays pure");
});
