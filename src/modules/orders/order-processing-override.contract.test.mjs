// MINI PHASE 00G - SOURCE-CONTRACT / security tests of the override wiring (plain node:test; reads source text only).
//   node --test src/modules/orders/order-processing-override.contract.test.mjs
// KIND: source-level checks. They prove the decorators, parameters and call sites are what the design requires. They do NOT boot
// Nest, run a guard, or send an HTTP request - a runtime guard test needs the real dependencies (not installable here).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const read = (p) => readFileSync(path.join(root, p), "utf8");
const controller = read("src/modules/orders/orders.controller.ts");
const service = read("src/modules/orders/orders.service.ts");

/** The decorator block + method signature that precedes/contains a route, e.g. route("Post", ":id/override/processing"). */
function routeBlock(src, verb, route) {
  const marker = `@${verb}('${route}')`;
  const at = src.indexOf(marker);
  assert.ok(at > -1, `route ${verb} ${route} exists`);
  const start = src.lastIndexOf("\n\n", at); // the decorators of one handler are one paragraph
  const end = src.indexOf("\n  }\n", at);
  return src.slice(start, end + 5);
}
const classBody = (src, name) => src.slice(src.indexOf(`class ${name}`));
function walk(dir, out = []) {
  for (const f of readdirSync(dir)) {
    const p = path.join(dir, f);
    if (f === "node_modules") continue;
    statSync(p).isDirectory() ? walk(p, out) : out.push(p);
  }
  return out;
}

test("GET and POST /orders/:id/override/processing exist and are Super Admin only (@Roles(Role.SUPER_ADMIN) and nothing else)", () => {
  for (const [verb, perm] of [["Get", "orders.view"], ["Post", "orders.process"]]) {
    const b = routeBlock(controller, verb, ":id/override/processing");
    assert.match(b, /@Roles\(Role\.SUPER_ADMIN\)/, `${verb}: Roles is Super Admin`);
    assert.doesNotMatch(b, /@Roles\([^)]*(Role\.ADMIN|Role\.STAFF|Role\.CUSTOMER)/, `${verb}: no Admin / Staff / Customer role`);
    assert.match(b, new RegExp(`@RequirePermissions\\('${perm.replace(".", "\\.")}'\\)`), `${verb}: ${perm} permission as well`);
    assert.match(b, /@ApiBearerAuth\(\)/);
  }
});
test("neither override route accepts a body, query or any caller-chosen status (the target is fixed server-side)", () => {
  for (const verb of ["Get", "Post"]) {
    const b = routeBlock(controller, verb, ":id/override/processing");
    assert.doesNotMatch(b, /@Body\(|@Query\(/, `${verb}: no @Body / @Query`);
    assert.match(b, /@Param\('id'\) id: string/);
    assert.match(b, /@CurrentUser\('id'\) actorId: string/);
  }
  const post = routeBlock(controller, "Post", ":id/override/processing");
  assert.match(post, /this\.ordersService\.overrideToProcessing\(id, actorId\)/);
  const get = routeBlock(controller, "Get", ":id/override/processing");
  assert.match(get, /this\.ordersService\.getProcessingOverrideState\(id, actorId\)/);
});
test("the actor is the authenticated user (@CurrentUser), never a request field", () => {
  const post = routeBlock(controller, "Post", ":id/override/processing");
  assert.doesNotMatch(post, /req\.body|actorId:\s*string\s*=\s*['"]/);
});
test("direct API bypass: the ordinary PATCH :id/status route passes NO options, so it can never set superAdminOverride", () => {
  const b = routeBlock(controller, "Patch", ":id/status");
  assert.match(b, /this\.ordersService\.updateStatus\(id, dto\.status, actorId\)/);
  assert.doesNotMatch(b, /superAdminOverride/);
});
test("direct API bypass: the status DTO has exactly one field (status) and the global pipe rejects unknown properties", () => {
  const dto = read("src/modules/orders/dto/update-order-status.dto.ts");
  const cls = dto.slice(dto.indexOf("class UpdateOrderStatusDto"), dto.indexOf("}", dto.indexOf("class UpdateOrderStatusDto")));
  assert.deepEqual([...cls.matchAll(/^\s+(\w+)!:/gm)].map((m) => m[1]), ["status"]);
  assert.doesNotMatch(dto, /superAdminOverride/i);
  const main = read("src/main.ts");
  assert.match(main, /whitelist:\s*true/);
  assert.match(main, /forbidNonWhitelisted:\s*true/, "a body such as { status, superAdminOverride: true } is a 400");
});
test("the override option has exactly ONE producer: overrideToProcessing() inside OrdersService", () => {
  const hits = walk(path.join(root, "src"))
    .filter((f) => /\.(ts|mjs)$/.test(f) && !/\.(spec|test)\./.test(f))
    .filter((f) => readFileSync(f, "utf8").includes("superAdminOverride: true"))
    .map((f) => path.relative(root, f).split(path.sep).join("/"));
  const inService = (service.match(/updateStatus\([^)]*\{\s*superAdminOverride:\s*true\s*\}\)/g) ?? []).length;
  assert.equal(inService, 1, "exactly one call site passes { superAdminOverride: true }");
  assert.match(service, /return this\.updateStatus\(id, OrderStatus\.PROCESSING, actorId, \{ superAdminOverride: true \}\);/);
  for (const f of hits) assert.ok(/orders\.service\.ts$|order-processing-override\.util\.ts$/.test(f), `unexpected producer: ${f}`);
});
test("no other controller / service (bulk, manage, third-party, platform) can reach the override option", () => {
  const offenders = walk(path.join(root, "src"))
    .filter((f) => /\.ts$/.test(f) && !/\.(spec|test)\./.test(f) && !/orders\.service\.ts$|order-processing-override\.util\.ts$/.test(f))
    .filter((f) => /superAdminOverride\s*:\s*true|overrideToProcessing|opts\.superAdminOverride\b/.test(readFileSync(f, "utf8")))
    .map((f) => path.relative(root, f).split(path.sep).join("/"));
  // the controller is allowed exactly to call overrideToProcessing / getProcessingOverrideState
  assert.deepEqual(offenders, ["src/modules/orders/orders.controller.ts"]);
});
test("service: updateStatus re-verifies the actor from the STORED role and fixes the target to PROCESSING", () => {
  const body = service.slice(service.indexOf("async updateStatus(id: string, status: OrderStatus"));
  const head = body.slice(0, body.indexOf("if (order.status === status) return order;"));
  assert.match(head, /status !== OrderStatus\.PROCESSING/);
  assert.match(head, /BadRequestException\('The Super Admin override can only move an order to PROCESSING\.'\)/);
  assert.match(head, /!actorId \|\| !\(await this\.isSuperAdminActor\(actorId\)\)/);
  assert.match(head, /ForbiddenException\('Only a Super Admin can move an order to Processing from any status\.'\)/);
});
test("service: the override lifts ONLY the transition table and the per-status permission (every other protection runs)", () => {
  const body = service.slice(service.indexOf("async updateStatus(id: string, status: OrderStatus"));
  assert.match(body, /if \(!superAdminOverride && !allowed\.includes\(status\)\)/);
  assert.match(body, /if \(!superAdminOverride && isSensitiveReopen && actorId !== undefined\)/);
  assert.match(body, /if \(!superAdminOverride && actorId !== undefined\)\s*\{\s*const needed = STATUS_PERMISSION/);
  // the guarded compare-and-swap, the deleted-order guard, the stock policy and the history event are not conditional on the flag
  assert.match(body, /where: \{ id: order\.id, status: order\.status, deletedAt: null \}/);
  assert.match(body, /stockEffectOfStatusChange\(order\.status, status/);
  assert.match(body, /deductStockForReopen\(tx as any, unitsInLockOrder/);
  assert.match(body, /throw new BadRequestException\(\s*`Cannot reopen order/);
  assert.equal((body.match(/superAdminOverride/g) ?? []).length >= 6, true);
});
test("service: isSuperAdminActor reads the stored user (role + active), not the token and not an RBAC permission", () => {
  const m = service.slice(service.indexOf("async isSuperAdminActor"), service.indexOf("private async latestStatusEvent"));
  assert.match(m, /this\.prisma\.user\.findUnique\(\{ where: \{ id: actorId \}, select: \{ role: true, isActive: true \} \}\)/);
  assert.match(m, /user\.role === Role\.SUPER_ADMIN/);
  assert.match(m, /user\.isActive !== false/);
  assert.doesNotMatch(m, /userHasPermission|force_process/);
});
test("service: overrideToProcessing refuses a non-Super-Admin BEFORE reading the order, then judges the window from the latest event", () => {
  const m = service.slice(service.indexOf("async overrideToProcessing"), service.indexOf("// MINI PHASE 00G: `opts.superAdminOverride`"));
  assert.ok(m.indexOf("isSuperAdminActor") < m.indexOf("this.findOne(id)"), "actor check precedes the order read");
  assert.match(m, /throw new ForbiddenException\(first\.message\)/);
  assert.match(m, /isOverrideWindowOpen\(order\.status, await this\.latestStatusEvent/);
  assert.match(m, /ConflictException\(verdict\.message\)/);
  assert.match(m, /verdict\.kind === 'ALREADY_UNLOCKED'\) return order/);
});
test("service: GET state is Super Admin only (403 for anyone else)", () => {
  const m = service.slice(service.indexOf("async getProcessingOverrideState"), service.indexOf("async overrideToProcessing"));
  assert.match(m, /!\(await this\.isSuperAdminActor\(actorId\)\)/);
  assert.match(m, /throw new ForbiddenException\('Only a Super Admin can use the Processing override\.'\)/);
});
test("service: the override event is the ordinary STATUS_CHANGED history event, stamped with the fixed note and metadata, and audited", () => {
  assert.match(service, /\.\.\.\(superAdminOverride \? \{ note: PROCESSING_OVERRIDE_EVENT_NOTE \} : \{\}\)/);
  assert.match(service, /\.\.\.\(superAdminOverride \? buildOverrideEventMetadata\(\{ previousStatus: order\.status \}\) : \{\}\)/);
  assert.match(service, /\.\.\.\(superAdminOverride \? \{ superAdminOverride: true \} : \{\}\)/, "audit entry says so");
  assert.match(service, /action: 'order\.status_change'/);
});
test("service: item edit - Super Admin processing permission is status CAS protected, payment guard untouched", () => {
  const m = service.slice(service.indexOf("const maybeOverride = pre.status === OrderStatus.PROCESSING"), service.indexOf("// True when an item edit with this client Idempotency-Key"));
  assert.match(m, /itemsEditStatusGate\(\{/);
  assert.match(m, /status: viaOverride \? OrderStatus\.PROCESSING : OrderStatus\.PENDING, deletedAt: null/);
  assert.doesNotMatch(m, /viaOverride && !\(await this\.overrideWindowOpenFor\(tx, pre\.id\)\)/);
  assert.match(m, /invoiceBlocksItemsEdit\(\{ hasInvoice: !!current\.invoice, viaOverride \}\)/);
  assert.match(m, /current\.paymentStatus !== PaymentStatus\.UNPAID \|\|\s*payments\.length > 1 \|\|\s*payments\.some\(\(p: any\) => p\.status !== PaymentStatus\.UNPAID \|\| p\.txnId\)/);
  assert.match(m, /This order has payment activity; items cannot be edited/);
});
test("service: invoiceKeptUnchanged is recorded in BOTH the order event and the audit entry of an override edit; the invoice is never written", () => {
  assert.match(service, /superAdminOverrideEdit: true, \.\.\.\(current\.invoice \? \{ invoiceKeptUnchanged: true \} : \{\}\)/, "order event metadata");
  assert.match(service, /after: viaOverride \? \{ \.\.\.after, superAdminOverrideEdit: true, \.\.\.\(invoiceKeptUnchanged \? \{ invoiceKeptUnchanged: true \} : \{\}\) \} : after/, "audit entry");
  const edit = service.slice(service.indexOf("const maybeOverride = pre.status"), service.indexOf("// True when an item edit with this client Idempotency-Key"));
  assert.doesNotMatch(edit, /tx\.invoice\.(update|updateMany|create|upsert|delete)/, "edit never touches the invoice row");
});
test("third-party edit: only the invoice rule is waived inside the window (status + payment rules stay), and the audit carries the flags", () => {
  const util = read("src/modules/orders/crud/order-crud.util.ts");
  assert.match(util, /if \(o\.hasInvoice && !opts\.superAdminOverrideWindow\) return 'An invoice has already been issued/);
  assert.match(util, /A payment is already recorded for this order; items and amounts can no longer be edited/);
  const crud = read("src/modules/orders/crud/order-crud.service.ts");
  assert.match(crud, /this\.orders\.superAdminEditWindowOpen\(actorId, current\.id, tx\)/, "window judged on the locked transaction state");
  assert.match(crud, /overrideAuditFlags = \{ superAdminOverrideEdit: true, \.\.\.\(current\.invoice \? \{ invoiceKeptUnchanged: true \} : \{\}\) \}/);
  assert.match(crud, /\]\.sort\(\), \.\.\.overrideAuditFlags \}/);
  assert.doesNotMatch(crud.slice(crud.indexOf("superAdminEditWindowOpen")), /tx\.invoice\.(update|updateMany|create|upsert|delete)/);
});
test("the override needs no migration: no schema / migration file mentions it", () => {
  const hits = walk(path.join(root, "prisma")).filter((f) => /superAdminOverride|override\/processing/i.test(readFileSync(f, "utf8")));
  assert.deepEqual(hits, []);
});
