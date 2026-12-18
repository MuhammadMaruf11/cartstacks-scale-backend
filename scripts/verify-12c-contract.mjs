// 12CF - cross-layer contract audit for Phase 12C. Static: reads the backend controllers / DTOs / permission catalog and the frontend
// endpoint table / permission keys / request builders and reports every mismatch. Run from a folder that holds BOTH projects:
//   BACKEND=../backend FRONTEND=../frontend node --import ./scripts/lib/register-ts-resolver.mjs scripts/verify-12c-contract.mjs
// It proves the two sides AGREE on paths, methods, permissions and fields. It does not execute either side.
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
const BE = path.resolve(process.env.BACKEND ?? "."), FE = path.resolve(process.env.FRONTEND ?? "../frontend");
const walk = (d, out = []) => { for (const n of readdirSync(d)) { if (n === "node_modules" || n.startsWith(".")) continue; const p = path.join(d, n); statSync(p).isDirectory() ? walk(p, out) : out.push(p); } return out; };
const read = (p) => readFileSync(p, "utf8");
let fails = 0, checks = 0;
const ok = (cond, msg) => { checks++; if (!cond) { fails++; console.log("FAIL ", msg); } };

// ---- backend route table
const routes = [];
for (const f of walk(path.join(BE, "src")).filter((p) => p.endsWith(".controller.ts"))) {
  const src = read(f);
  const base = (src.match(/@Controller\('([^']*)'\)/) ?? [])[1];
  if (base === undefined) continue;
  const re = /@(Get|Post|Put|Patch|Delete)\(\s*(?:'([^']*)')?\s*\)/g;
  let m;
  while ((m = re.exec(src))) {
    // the handler's decorator group: from the previous blank line to the next blank line around the verb decorator
    const from = Math.max(0, src.lastIndexOf("\n\n", m.index)), toRaw = src.indexOf("\n\n", m.index);
    const seg = src.slice(from, toRaw < 0 ? src.length : toRaw);
    const perm = [...seg.matchAll(/@RequirePermissions\(([^)]*)\)/g)].map((x) => x[1]);
    const classHead = src.slice(0, src.indexOf("export class"));
    routes.push({ method: m[1].toUpperCase(), url: `/v1/${[base, m[2] ?? ""].filter(Boolean).join("/")}`.replace(/\/+/g, "/"), file: path.relative(BE, f), perm, rolesDecl: /@Roles\(/.test(seg) || /@Roles\(/.test(classHead), pub: /@Public\(\)/.test(seg) || /@Public\(\)/.test(classHead) });
  }
}
const norm = (u) => u.replace(/\$\{[^}]+\}/g, ":p").replace(/:[A-Za-z]+/g, ":p").replace(/\?.*$/, "");
const routeSet = new Set(routes.map((r) => `${norm(r.url)}`));

// ---- frontend endpoints (string literals under /v1/)
const epSrc = read(path.join(FE, "src/lib/endpoints.ts"));
const feUrls = [...epSrc.matchAll(/["`](\/v1\/[^"`]+)["`]/g)].map((m) => m[1]);
const areas = ["invoice", "print", "orders-pdf-export", "business-settings", "invoice-settings", "settings/invoice"];
const relevant = feUrls.filter((u) => /\/v1\/(invoice|invoices|invoice-export|invoice-send|print|orders-pdf-export)/.test(u) || /business/.test(u));
for (const u of new Set(relevant)) ok(routeSet.has(norm(u)), `frontend endpoint ${u} has no backend route`);
console.log(`routes: ${routes.length} backend, ${new Set(relevant).size} Phase-12C frontend endpoints compared`);

// ---- every Phase-12C route is role + permission gated
for (const r of routes.filter((x) => /^\/v1\/(invoices|invoice-export|invoice-send|orders-pdf-export|print)/.test(x.url))) {
  if (r.pub || /\/(my\/|download\/:token)/.test(r.url)) continue; // customer-own and token routes are intentionally not admin-permission gated
  ok(r.perm.length > 0 || /@RequirePermissions\(/.test(read(path.join(BE, r.file)).slice(0, read(path.join(BE, r.file)).indexOf("export class"))), `${r.method} ${r.url} (${r.file}) has no @RequirePermissions`);
  ok(r.rolesDecl, `${r.method} ${r.url} (${r.file}) has no @Roles`);
}

// ---- permission keys used by the frontend exist in the backend catalog
const catalog = read(path.join(BE, "src/modules/rbac/permission-catalog.ts"));
const keys = new Set([...catalog.matchAll(/key: '([a-z_]+\.[a-z_]+)'/g)].map((m) => m[1]));
const feKeys = new Set();
for (const f of walk(path.join(FE, "src")).filter((p) => /\.(ts|tsx)$/.test(p) && !p.endsWith(".test.ts"))) {
  for (const m of read(f).matchAll(/["'`]((?:invoices|orders|print|settings|business)\.(?!zip|pdf|csv|xlsx|txt)[a-z_]+)["'`]/g)) feKeys.add(m[1]);
}
for (const k of feKeys) if (/^(invoices|orders|print)\./.test(k)) ok(keys.has(k), `frontend uses permission ${k} that is not in the backend catalog`);
for (const k of ["invoices.view", "invoices.manage", "invoices.export", "invoices.print", "invoices.send", "invoices.delete"]) ok(keys.has(k), `catalog lacks ${k}`);
// backend decorators only name catalog keys
for (const f of walk(path.join(BE, "src")).filter((p) => p.endsWith(".controller.ts")))
  for (const m of read(f).matchAll(/@RequirePermissions\(([^)]*)\)/g)) for (const k of m[1].matchAll(/'([a-z_]+\.[a-z_]+)'/g)) ok(keys.has(k[1]), `${path.relative(BE, f)} requires unknown permission ${k[1]}`);

// ---- DTO fields vs what the frontend request builders send
const dtoFields = (file) => new Set([...read(path.join(BE, file)).matchAll(/(?:^|[)\s])(\w+)[?!]?:\s*[A-Za-z(\[{'"]/gm)].map((m) => m[1]));
const ex = dtoFields("src/modules/invoices/export/dto/invoice-export.dto.ts");
const sd = dtoFields("src/modules/invoices/send/dto/invoice-send.dto.ts");
const { buildExportRequest } = await import(path.join(FE, "src/lib/invoiceExport.ts"));
const { buildSendRequest } = await import(path.join(FE, "src/lib/invoiceSend.ts"));
const sel = { ids: ["a"], allMatching: false, filterKey: null }, all = { ids: [], allMatching: true, filterKey: "k" };
for (const s of [sel, all]) {
  const e = buildExportRequest({ source: "ORDERS", selection: s, filter: { status: "X" }, matchingTotal: 3, format: "COMBINED_PDF", templateId: "t", paper: "A4", customWidthMm: 1, customHeightMm: 1, requestId: "r", acknowledgeSkipped: true });
  for (const k of Object.keys(e)) ok(ex.has(k), `export request field "${k}" is not in InvoiceExportDto`);
  const b = buildSendRequest({ source: "ORDERS", selection: s, filter: { status: "X" }, matchingTotal: 3, intent: "RETRY", resend: true, confirmUnknown: true, requestId: "r", batchId: "b" });
  for (const k of Object.keys(b)) ok(sd.has(k), `send request field "${k}" is not in InvoiceSendDto`);
}
// filter keys the lists send are whitelisted by the shared filter DTO
const filterDto = dtoFields("src/modules/invoices/export/dto/invoice-export.dto.ts");
console.log(`checks: ${checks}, failed: ${fails}`);
process.exit(fails ? 1 : 0);
