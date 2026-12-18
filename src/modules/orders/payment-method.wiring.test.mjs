import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");

test("payment method writes are Super Admin gated and recalculate from a row-locked order inside one transaction", () => {
  const controller = read("./orders.controller.ts");
  const start = controller.indexOf("@Patch(':id/payment-method')");
  const route = controller.slice(controller.lastIndexOf("@Roles(", start), controller.indexOf("@Patch(':id/payment-method')", start) + 80);
  assert.match(route, /@Roles\(Role\.SUPER_ADMIN\)/);
  assert.match(route, /@RequirePermissions\('orders\.update'\)/);

  const service = read("./orders.service.ts");
  const method = service.slice(service.indexOf("async updatePaymentMethod("), service.indexOf("async remove(", service.indexOf("async updatePaymentMethod(")));
  assert.match(method, /isSuperAdminActor\(actorId\)/);
  assert.match(method, /paymentMethodFeeSnapshot\(/);
  assert.match(method, /this\.prisma\.\$transaction/);
  assert.match(method, /SELECT id FROM orders WHERE id = \$\{id\} FOR UPDATE/);
  assert.match(method, /tx\.order\.findUnique\(\{ where: \{ id \}, include: ORDER_INCLUDE \}\)/);
  assert.match(method, /paymentMethodSnapshot: paymentMethod, platformFee, feeKind, total/);
  assert.match(method, /paymentPlaceholder/);
  assert.match(method, /tx\.payment\.update\([\s\S]*?gateway: paymentMethod, amount: total/);
  assert.doesNotMatch(method, /payment\.(?:create|delete)/, "method changes cannot fabricate or delete payment records");
});

test("order edit and bulk edit reject payment method changes for non-Super-Admins", () => {
  assert.match(read("./crud/order-manage.service.ts"), /dto\.paymentMethod !== undefined && !\(await this\.orders\.isSuperAdminActor\(actorId\)\)/);
  assert.match(read("./bulk-actions/order-bulk-actions.service.ts"), /changes\.paymentMethod !== undefined && !\(await this\.orders\.isSuperAdminActor\(actorId\)\)/);
});
