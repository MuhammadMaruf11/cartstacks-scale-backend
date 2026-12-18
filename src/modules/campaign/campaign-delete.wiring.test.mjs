// PHASE 06B — source-level wiring checks (no Nest / database here: they prove decorators and the delete path are in place, NOT that a
// request was served). Run: npm run test:campaign-delete
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PERMISSION_CATALOG, DEFAULT_ROLE_PERMISSIONS } from "../rbac/permission-catalog.ts";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const controller = read("./campaign.controller.ts");
const service = read("./campaign.service.ts");
const core = read("./campaign-delete.core.ts");
const schema = read("../../../prisma/schema.prisma");

function handler(route) {
  const i = controller.indexOf(route);
  assert.ok(i >= 0, `${route} exists`);
  return controller.slice(controller.lastIndexOf("\n\n", i), controller.indexOf("\n  }\n", i));
}
const removeBody = () => { const i = service.indexOf("async remove(id: string)"); return service.slice(i, service.indexOf("// Public: the single campaign", i)); };

test("[authorization] DELETE /campaigns/:id keeps the admin tier, adds the EXISTING campaigns.delete permission, is not public", () => {
  const h = handler("@Delete(':id')");
  assert.match(h, /@Roles\(Role\.SUPER_ADMIN, Role\.ADMIN\)/);
  assert.match(h, /@RequirePermissions\('campaigns\.delete'\)/);
  assert.ok(!/@Public\(\)/.test(h));
  assert.ok(PERMISSION_CATALOG.some((p) => p.key === "campaigns.delete"), "permission already existed in the catalog");
  assert.ok(DEFAULT_ROLE_PERMISSIONS.admin.includes("campaigns.delete"), "Admin role already has it by default");
  assert.equal(PERMISSION_CATALOG.filter((p) => p.key.startsWith("campaigns.")).length, 5, "no new campaigns.* permission added");
});
test("[authorization] still only the two read-only public routes are @Public", () => {
  const pub = [...controller.matchAll(/@Public\(\)\s*@Get\('([^']+)'\)/g)].map((m) => m[1]).sort();
  assert.deepEqual(pub, ["active", "active/products"]);
});
test("[wiring] remove() uses the shared delete flow in a transaction and maps errors to 404 / 409", () => {
  const b = removeBody();
  assert.match(b, /runCampaignDelete\(/); assert.match(b, /this\.prisma\.\$transaction\(/);
  assert.match(b, /NotFoundException/); assert.match(b, /ConflictException/);
});
test("[wiring] remove() deletes only campaign_products of this campaign + the campaign row; no other model is written", () => {
  const b = removeBody();
  const writes = [...b.matchAll(/tx\.(\w+)\.(delete|deleteMany|update|updateMany|create|createMany|upsert)\(/g)].map((m) => `${m[1]}.${m[2]}`).sort();
  assert.deepEqual(writes, ["campaign.delete", "campaignProduct.deleteMany"]);
  assert.ok(!/(product|order|orderItem|customer|user)\.(delete|update)/i.test(b.replace(/campaignProduct/g, "")));
  assert.ok(!/\$executeRaw|\$queryRaw|TRUNCATE/i.test(b));
});
test("[wiring] the reminder is cancelled AFTER the delete committed, and the storefront cache/live notify still run", () => {
  const b = removeBody();
  assert.ok(b.indexOf("runCampaignDelete(") < b.indexOf("cancelReminder("));
  assert.match(b, /invalidateProductCache\(/); assert.match(b, /notifyProducts\(/);
});
test("[core] the order-line check and the live check exist; nothing in the core imports prisma", () => {
  assert.match(core, /code: 'HAS_ORDERS'/); assert.match(core, /code: 'ACTIVE'/);
  assert.ok(!/@prisma|PrismaService/.test(core));
});
test("[scope] no schema change: FKs unchanged (SetNull on order items, cascade on campaign_products); no migration added", () => {
  assert.match(schema, /campaign\s+Campaign\? @relation\(fields: \[campaignId\], references: \[id\], onDelete: SetNull\)/);
  assert.match(schema, /campaign\s+Campaign @relation\(fields: \[campaignId\], references: \[id\], onDelete: Cascade\)/);
  assert.ok(!/06b|campaign.?delete/i.test(readFileSync(new URL("../../../prisma/migration-checksums.json", import.meta.url), "utf8")));
});
test("[06A regression] export route, shared filter and export wiring are untouched by 06B", () => {
  assert.match(handler("@Get('export')"), /@RequirePermissions\('campaigns\.view'\)/);
  assert.match(service, /buildCampaignWhere\(normalizeCampaignFilters\(filters\)/);
  assert.match(service, /async exportCsv\(/);
});
