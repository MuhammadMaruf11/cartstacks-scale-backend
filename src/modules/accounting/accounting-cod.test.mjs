// MINI PHASE 11 - accounting reports keep the historical Platform Fee apart from the COD fee.
//   node --import ./scripts/lib/register-ts-resolver.mjs --test src/modules/accounting/accounting-cod.test.mjs
// [EXECUTED] the real accounting-rules.ts; [SOURCE-LEVEL] the SQL / mapping text in accounting.service.ts (needs Prisma + PostgreSQL to run)
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildSalesReport } from "./accounting-rules.ts";

const svc = readFileSync(new URL("./accounting.service.ts", import.meta.url), "utf8");
const row = (status, orders, gross, disc, coupon, delivery, fees, codFees, total) => ({ status, orders, gross, discounts: disc, couponDiscounts: coupon, delivery, fees, codFees, total });

test("[EXECUTED] historical-only data: platformFees unchanged, codFees 0, rows without codFees still work", () => {
  const r = buildSalesReport([
    { status: "COMPLETED", orders: 2, gross: 4000, discounts: 200, couponDiscounts: 100, delivery: 120, fees: 10, total: 3930 },
  ]);
  assert.equal(r.completed.platformFees, 10);
  assert.equal(r.completed.codFees, 0);
  assert.equal(r.completed.orderValue, 3930);
});
test("[EXECUTED] COD fees never leak into platformFees; identity gross - discounts + delivery + fees = order value", () => {
  const r = buildSalesReport([
    row("COMPLETED", 1, 2000, 0, 0, 60, 5, 0, 2065),
    row("COMPLETED", 1, 2000, 200, 200, 60, 0, 20, 1880),
    row("PENDING", 1, 450, 0, 0, 60, 0, 4.5, 514.5),
    row("CANCELLED", 1, 1000, 0, 0, 60, 0, 10, 1070),
  ]);
  assert.equal(r.completed.platformFees, 5);
  assert.equal(r.completed.codFees, 20);
  assert.equal(r.booked.platformFees, 5);
  assert.equal(r.booked.codFees, 24.5);
  assert.equal(r.excluded.codFees, 10);
  for (const b of [r.completed, r.booked, r.excluded]) {
    assert.equal(+(b.grossProductAmount - b.discounts + b.deliveryCharges + b.platformFees + b.codFees).toFixed(2), b.orderValue);
  }
  assert.equal(r.completed.netSales, 3800); // net sales still excludes every fee
});
test("[SOURCE-LEVEL] SQL splits the one fee column by feeKind (platform = feeKind <> 'COD', cod = 'COD') for sales and refunds", () => {
  assert.match(svc, /SUM\(o\."platformFee"\) FILTER \(WHERE o\."feeKind" <> 'COD'\), 0\)::text AS fees/);
  assert.match(svc, /SUM\(o\."platformFee"\) FILTER \(WHERE o\."feeKind" = 'COD'\), 0\)::text AS "codFees"/);
  assert.match(svc, /REFUNDED' AND o\."feeKind" <> 'COD'/);
  assert.match(svc, /REFUNDED' AND o\."feeKind" = 'COD'/);
  assert.match(svc, /codFees: \{/);
});
test("[SOURCE-LEVEL] collections ledger + CSV: platformFee / codFee split, platformFee + codFee = the stored fee", () => {
  assert.match(svc, /platformFee: r\.fee_kind === 'COD' \? 0 : money\(r\.fee\), codFee: r\.fee_kind === 'COD' \? money\(r\.fee\) : 0/);
  assert.match(svc, /\(o\."feeKind" = 'COD'\) AS has_cod/);
  assert.doesNotMatch(svc, /BOOL_OR\(LOWER\(p\.gateway\) = 'cod'\) AS has_cod/);
  assert.match(svc, /'Platform fee', 'COD fee', 'Total'/);
  assert.match(svc, /'Platform fee portion', 'COD fee portion'/);
});
