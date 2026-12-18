// MINI PHASE 12 backend tests.  npm run test:bd-address
//   [EXECUTED]     real TypeScript helpers run under node (no database, no HTTP server, no Nest container)
//   [SOURCE-LEVEL] wiring is checked by reading the source: there is no node_modules, Prisma client, tsc or database in the sandbox
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { planProfileAddressUpdate } from "./profile-address.util.ts";
import { validateAddressSelection, buildOrderAddressSnapshot } from "../../common/bd-address/bd-address.util.ts";

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");
const code = (t) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const OK = { addressDivisionId: "dhaka-division", addressDistrictId: "gazipur", addressThanaId: "gazipur.kaliakair" };

test("[EXECUTED] profile update without the new keys writes nothing (legacy profiles untouched)", () => {
  assert.deepEqual(planProfileAddressUpdate(null, {}), { data: {}, problems: [] });
  assert.deepEqual(planProfileAddressUpdate(OK, {}), { data: {}, problems: [] });
  assert.deepEqual(planProfileAddressUpdate(null, { addressDivisionId: undefined }), { data: {}, problems: [] });
});
test("[EXECUTED] a valid chain is saved, all three columns written together", () => {
  assert.deepEqual(planProfileAddressUpdate(null, OK), { data: OK, problems: [] });
});
test("[EXECUTED] null / empty clears; clearing the division clears the whole chain consistently", () => {
  assert.deepEqual(planProfileAddressUpdate(OK, { addressDivisionId: null, addressDistrictId: null, addressThanaId: null }).data,
    { addressDivisionId: null, addressDistrictId: null, addressThanaId: null });
  assert.deepEqual(planProfileAddressUpdate(OK, { addressDivisionId: "", addressDistrictId: "", addressThanaId: "" }).data,
    { addressDivisionId: null, addressDistrictId: null, addressThanaId: null });
});
test("[EXECUTED] a partial valid prefix is accepted (profile fields are optional)", () => {
  assert.equal(planProfileAddressUpdate(null, { addressDivisionId: "dhaka-division", addressDistrictId: null, addressThanaId: null }).problems.length, 0);
  assert.equal(planProfileAddressUpdate(null, { addressDivisionId: "dhaka-division", addressDistrictId: "gazipur", addressThanaId: null }).problems.length, 0);
});
test("[EXECUTED] mismatched / unknown chains are rejected and nothing is written", () => {
  for (const patch of [
    { ...OK, addressDivisionId: "sylhet-division" },
    { ...OK, addressThanaId: "dhaka.savar" },
    { ...OK, addressDistrictId: "atlantis" },
    { addressDistrictId: "gazipur", addressThanaId: "gazipur.kaliakair", addressDivisionId: null },
  ]) {
    const r = planProfileAddressUpdate(null, patch);
    assert.ok(r.problems.length > 0, JSON.stringify(patch));
    assert.deepEqual(r.data, {});
  }
});
test("[EXECUTED] an omitted key keeps its stored value and the MERGED chain is what gets validated", () => {
  // stored gazipur chain, patch moves only the division -> merged chain (sylhet + gazipur + kaliakair) is invalid
  const r = planProfileAddressUpdate(OK, { addressDivisionId: "sylhet-division" });
  assert.ok(r.problems.length > 0);
  // patch only the thana inside the stored district
  const r2 = planProfileAddressUpdate(OK, { addressThanaId: "gazipur.sreepur" });
  assert.deepEqual(r2, { data: { ...OK, addressThanaId: "gazipur.sreepur" }, problems: [] });
});
test("[EXECUTED] checkout: invalid combinations rejected, complete chain accepted, snapshot built from official names", () => {
  assert.equal(validateAddressSelection({ divisionId: "sylhet-division", districtId: "gazipur", thanaId: "gazipur.kaliakair" }, { requireAll: true }).ok, false);
  assert.equal(validateAddressSelection({ divisionId: "dhaka-division", districtId: "gazipur" }, { requireAll: true }).ok, false);
  const snap = buildOrderAddressSnapshot({ divisionId: "dhaka-division", districtId: "gazipur", thanaId: "gazipur.kaliakair" }, "Flat 4B, Road 2");
  assert.equal(snap.division, "Dhaka"); assert.equal(snap.district, "Gazipur"); assert.equal(snap.thana, "Kaliakair"); assert.equal(snap.addressLine, "Flat 4B, Road 2");
});

// ------------------------------------------------------------------ source-level wiring
const orders = code(read("modules/orders/orders.service.ts"));
const dto = code(read("modules/orders/dto/create-orders.dto.ts"));
const users = code(read("modules/users/users.service.ts"));
const profDto = code(read("modules/users/dto/update-profile.dto.ts"));
const schema = read("../prisma/schema.prisma");
const mig = read("../prisma/migrations/20270122010000_user_structured_address/migration.sql");

test("[SOURCE-LEVEL] order creation validates the chain BEFORE the replay/duplicate guards and writes the snapshot", () => {
  const iValidate = orders.indexOf("validateAddressSelection(dto.address, { requireAll: true })");
  const iReplay = orders.indexOf("findIdempotentOrder(idempotencyKey, dto)");
  assert.ok(iValidate > 0 && iReplay > iValidate, "validation must come first");
  assert.match(orders, /INVALID_ADDRESS/);
  assert.match(orders, /\.\.\.\(addressSnapshot \? \{ shippingAddressSnapshot: addressSnapshot \} : \{\}\)/);
  assert.match(orders, /buildOrderAddressSnapshot\(dto\.address, dto\.address\.line\)/);
});
test("[SOURCE-LEVEL] shipping/COD/pricing code was not touched by this phase", () => {
  assert.match(orders, /deliveryZoneNameSnapshot: zone\?\.zoneName \?\? null/);
  assert.match(orders, /shippingAddress: dto\.shippingAddress,/);
  assert.match(orders, /chargesCodFee = !isAdminCreated && codFeeApplies\(COD_GATEWAY\)/);
});
test("[SOURCE-LEVEL] the order DTO field is optional and nested-validated; old payloads stay valid", () => {
  assert.match(dto, /@IsOptional\(\)\s*@ValidateNested\(\)\s*@Type\(\(\) => OrderAddressInputDto\)\s*address\?: OrderAddressInputDto;/);
  assert.match(dto, /class OrderAddressInputDto/);
  assert.match(dto, /shippingAddress!: string;/, "shippingAddress is still required, unchanged");
});
test("[SOURCE-LEVEL] profile update validates through the planner and no longer passes the raw dto to Prisma", () => {
  assert.match(users, /planProfileAddressUpdate\(current as any/);
  assert.match(users, /data: \{ \.\.\.rest, \.\.\.plan\.data \}/);
  const own = users.slice(users.indexOf("async updateOwnProfile"));
  assert.doesNotMatch(own, /data: dto,/, "updateOwnProfile must not pass the raw dto (the admin update() above it is unchanged)");
  assert.match(users, /addressDivisionId: true,\s*addressDistrictId: true,\s*addressThanaId: true/);
  assert.match(profDto, /addressThanaId\?: string \| null/);
});
test("[SOURCE-LEVEL] the migration is additive only", () => {
  const statements = mig.split("\n").filter((l) => l.trim() && !l.trim().startsWith("--"));
  assert.equal(statements.length, 3);
  for (const s of statements) assert.match(s, /^ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "address(Division|District|Thana)Id" VARCHAR\(120\);$/);
  assert.doesNotMatch(mig, /DROP|UPDATE|DELETE|NOT NULL|TRUNCATE|INSERT/i);
  assert.match(schema, /addressDivisionId String\? @db\.VarChar\(120\)/);
  assert.match(schema, /addressThanaId\s+String\? @db\.VarChar\(120\)/);
});
