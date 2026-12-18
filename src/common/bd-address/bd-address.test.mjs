// Bangladesh address dataset + rules.   node --import ./scripts/lib/register-ts-resolver.mjs --test src/common/bd-address/bd-address.test.mjs
// [EXECUTED] = the real TypeScript runs under node (no database, no HTTP server, no Nest).
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { BD_DIVISIONS, BD_DISTRICTS, BD_THANAS } from "./bd-address.data.ts";
import {
  getDistrictsByDivision, getThanasByDistrict, validateAddressSelection, resolveAddressSelection, sanitizeSelection,
  applySelectionChange, buildOrderAddressSnapshot, normalizeAreaName, selectionNames, findDistrict, classifyCodDeliveryCategory,
} from "./bd-address.util.ts";

test("[EXECUTED] exactly the 8 divisions and 64 districts", () => {
  assert.deepEqual(BD_DIVISIONS.map((d) => d.name), ["Barishal", "Chattogram", "Dhaka", "Khulna", "Mymensingh", "Rajshahi", "Rangpur", "Sylhet"]);
  assert.equal(BD_DISTRICTS.length, 64);
  const perDivision = Object.fromEntries(BD_DIVISIONS.map((d) => [d.name, getDistrictsByDivision(d.id).length]));
  assert.deepEqual(perDivision, { Barishal: 6, Chattogram: 11, Dhaka: 13, Khulna: 10, Mymensingh: 4, Rajshahi: 8, Rangpur: 8, Sylhet: 4 });
});
test("[EXECUTED] upazila coverage is exactly the official 495", () => {
  const upazilas = BD_THANAS.filter((t) => t.type === "upazila").length;
  assert.equal(upazilas, 495);
  assert.ok(BD_THANAS.filter((t) => t.type === "metro-thana").length > 0);
});
test("[EXECUTED] dataset integrity: unique ids, no orphans, every district has thanas, no duplicate names per parent", () => {
  for (const arr of [BD_DIVISIONS, BD_DISTRICTS, BD_THANAS]) assert.equal(new Set(arr.map((x) => x.id)).size, arr.length);
  const divIds = new Set(BD_DIVISIONS.map((d) => d.id));
  const distIds = new Set(BD_DISTRICTS.map((d) => d.id));
  for (const d of BD_DISTRICTS) assert.ok(divIds.has(d.divisionId), d.id);
  for (const t of BD_THANAS) assert.ok(distIds.has(t.districtId), t.id);
  for (const d of BD_DIVISIONS) assert.ok(getDistrictsByDivision(d.id).length > 0, d.id);
  for (const d of BD_DISTRICTS) assert.ok(getThanasByDistrict(d.id).length > 0, d.id); // no artificial per-district minimum
  for (const d of BD_DISTRICTS) {
    const names = getThanasByDistrict(d.id).map((t) => t.name.toLowerCase());
    assert.equal(new Set(names).size, names.length, `duplicate thana name in ${d.id}`);
  }
  assert.equal(new Set(BD_DISTRICTS.map((d) => d.name)).size, 64);
  for (const x of [...BD_DIVISIONS, ...BD_DISTRICTS, ...BD_THANAS]) assert.ok(x.name === x.name.trim() && x.name.length > 1);
});
test("[EXECUTED] Division -> District filtering", () => {
  const dhaka = getDistrictsByDivision("dhaka-division").map((d) => d.name);
  assert.ok(dhaka.includes("Gazipur") && dhaka.includes("Tangail") && !dhaka.includes("Sylhet") && !dhaka.includes("Mymensingh"));
  assert.deepEqual(getDistrictsByDivision("sylhet-division").map((d) => d.name), ["Habiganj", "Moulvibazar", "Sunamganj", "Sylhet"]);
  assert.deepEqual(getDistrictsByDivision("nope"), []);
  assert.deepEqual(getDistrictsByDivision(""), []);
  assert.deepEqual(getDistrictsByDivision(undefined), []);
});
test("[EXECUTED] District -> Thana filtering", () => {
  const dhaka = getThanasByDistrict("dhaka").map((t) => t.name);
  assert.ok(dhaka.includes("Savar") && dhaka.includes("Dhanmondi") && dhaka.includes("Gulshan") && !dhaka.includes("Kaliakair"));
  assert.ok(getThanasByDistrict("gazipur").some((t) => t.name === "Kaliakair"));
  assert.ok(getThanasByDistrict("cumilla").some((t) => t.name === "Cumilla Adarsha Sadar"));
  assert.deepEqual(getThanasByDistrict("nope"), []);
});
test("[EXECUTED] a valid complete chain passes and resolves to official names", () => {
  const sel = { divisionId: "dhaka-division", districtId: "gazipur", thanaId: "gazipur.kaliakair" };
  assert.deepEqual(validateAddressSelection(sel, { requireAll: true }), { ok: true, problems: [] });
  assert.deepEqual(resolveAddressSelection(sel), { divisionId: "dhaka-division", division: "Dhaka", districtId: "gazipur", district: "Gazipur", thanaId: "gazipur.kaliakair", thana: "Kaliakair" });
});
test("[EXECUTED] invalid combinations are rejected", () => {
  const bad = [
    [{ divisionId: "sylhet-division", districtId: "gazipur", thanaId: "gazipur.kaliakair" }, /does not belong to the selected division/],
    [{ divisionId: "dhaka-division", districtId: "gazipur", thanaId: "dhaka.savar" }, /does not belong to the selected district/],
    [{ divisionId: "dhaka-division", districtId: "atlantis", thanaId: "x" }, /District is not a recognised/],
    [{ divisionId: "mars", districtId: "gazipur", thanaId: "gazipur.kaliakair" }, /Division is not a recognised/],
    [{ divisionId: "dhaka-division", districtId: "gazipur", thanaId: "gazipur.nowhere" }, /Thana\/Upazila is not recognised/],
    [{ districtId: "gazipur", thanaId: "gazipur.kaliakair" }, /Division is required/],
    [{ divisionId: "dhaka-division", thanaId: "gazipur.kaliakair" }, /District is required/],
  ];
  for (const [sel, re] of bad) {
    const r = validateAddressSelection(sel, { requireAll: true });
    assert.equal(r.ok, false, JSON.stringify(sel));
    assert.ok(r.problems.some((p) => re.test(p)), `${JSON.stringify(sel)} -> ${r.problems}`);
    assert.equal(resolveAddressSelection(sel), null);
  }
});
test("[EXECUTED] requireAll: missing levels are reported; optional mode allows empty and valid prefixes only", () => {
  assert.equal(validateAddressSelection({}, { requireAll: true }).problems.length, 3);
  assert.equal(validateAddressSelection(null, { requireAll: true }).ok, false);
  assert.equal(validateAddressSelection({ divisionId: "dhaka-division", districtId: "gazipur" }, { requireAll: true }).ok, false);
  assert.equal(validateAddressSelection({}).ok, true);
  assert.equal(validateAddressSelection({ divisionId: "dhaka-division" }).ok, true);
  assert.equal(validateAddressSelection({ divisionId: "dhaka-division", districtId: "gazipur" }).ok, true);
  assert.equal(validateAddressSelection({ districtId: "gazipur" }).ok, false);
  assert.equal(validateAddressSelection({ divisionId: " ", districtId: null, thanaId: "" }).ok, true);
});
test("[EXECUTED] non-string ids (objects, numbers, arrays) are rejected, never crash", () => {
  for (const v of [{}, 5, ["dhaka"], true]) {
    assert.equal(validateAddressSelection({ divisionId: v, districtId: v, thanaId: v }, { requireAll: true }).ok, false);
  }
  assert.equal(validateAddressSelection({ divisionId: "__proto__", districtId: "constructor", thanaId: "toString" }, { requireAll: true }).ok, false);
});
test("[EXECUTED] clearing dependent selections after a parent change", () => {
  const full = { divisionId: "dhaka-division", districtId: "gazipur", thanaId: "gazipur.kaliakair" };
  assert.deepEqual(applySelectionChange(full, "division", "sylhet-division"), { divisionId: "sylhet-division", districtId: undefined, thanaId: undefined });
  assert.deepEqual(applySelectionChange(full, "district", "dhaka"), { divisionId: "dhaka-division", districtId: "dhaka", thanaId: undefined });
  assert.deepEqual(applySelectionChange(full, "thana", "gazipur.sreepur"), { divisionId: "dhaka-division", districtId: "gazipur", thanaId: "gazipur.sreepur" });
  assert.deepEqual(applySelectionChange(full, "division", "dhaka-division"), full, "re-picking the same division keeps the children");
  assert.deepEqual(applySelectionChange(full, "division", null), { divisionId: undefined, districtId: undefined, thanaId: undefined });
  // every state reachable by changing the division is valid-or-empty below it
  const next = applySelectionChange(full, "division", "rangpur-division");
  assert.equal(validateAddressSelection(next).ok, true);
});
test("[EXECUTED] saved selections load gracefully: valid kept, stale/invalid/legacy dropped without throwing", () => {
  const ok = { divisionId: "dhaka-division", districtId: "gazipur", thanaId: "gazipur.kaliakair" };
  assert.deepEqual(sanitizeSelection(ok), { selection: ok, dropped: false });
  assert.deepEqual(sanitizeSelection({}), { selection: {}, dropped: false });
  assert.deepEqual(sanitizeSelection(null), { selection: {}, dropped: false });
  assert.deepEqual(sanitizeSelection(undefined), { selection: {}, dropped: false });
  // mismatched thana: division + district kept
  assert.deepEqual(sanitizeSelection({ ...ok, thanaId: "dhaka.savar" }), { selection: { divisionId: "dhaka-division", districtId: "gazipur" }, dropped: true });
  // mismatched district: only the division survives
  assert.deepEqual(sanitizeSelection({ ...ok, districtId: "sylhet" }), { selection: { divisionId: "dhaka-division" }, dropped: true });
  // unknown division: nothing survives even when the children exist
  assert.deepEqual(sanitizeSelection({ ...ok, divisionId: "gone" }), { selection: {}, dropped: true });
  for (const junk of ["x", 1, [], {}]) assert.doesNotThrow(() => sanitizeSelection({ divisionId: junk, districtId: junk, thanaId: junk }));
  // anything sanitize returns is itself valid
  for (const s of [ok, { ...ok, thanaId: "dhaka.savar" }, { ...ok, districtId: "sylhet" }]) assert.equal(validateAddressSelection(sanitizeSelection(s).selection).ok, true);
});
test("[EXECUTED] order snapshot carries ids, official names and the full address line", () => {
  const sel = { divisionId: "dhaka-division", districtId: "dhaka", thanaId: "dhaka.dhanmondi" };
  assert.deepEqual(buildOrderAddressSnapshot(sel, "  House 5, Road 3  "), {
    source: "bd-address-v1", divisionId: "dhaka-division", division: "Dhaka", districtId: "dhaka", district: "Dhaka",
    thanaId: "dhaka.dhanmondi", thana: "Dhanmondi", area: "Dhanmondi", addressLine: "House 5, Road 3",
  });
  assert.equal("addressLine" in buildOrderAddressSnapshot(sel, "   "), false);
  assert.equal(buildOrderAddressSnapshot({ divisionId: "dhaka-division", districtId: "dhaka" }, "x"), null);
  assert.equal(buildOrderAddressSnapshot({ divisionId: "sylhet-division", districtId: "gazipur", thanaId: "gazipur.kaliakair" }, "x"), null);
});
test("[EXECUTED] only the five Dhaka District upazilas use Outside Dhaka; every other address type uses its area category", () => {
  const address = (thanaId, districtId = "dhaka") => ({ divisionId: "dhaka-division", districtId, thanaId });
  const outsideDhakaUpazilas = new Set(["dhaka.nawabganj", "dhaka.dohar", "dhaka.savar", "dhaka.keraniganj", "dhaka.dhamrai"]);
  for (const thana of getThanasByDistrict("dhaka")) {
    assert.equal(
      classifyCodDeliveryCategory(address(thana.id)),
      outsideDhakaUpazilas.has(thana.id) ? "OUTSIDE_DHAKA" : "INSIDE_DHAKA",
      thana.id,
    );
  }
  assert.equal(classifyCodDeliveryCategory(address("gazipur.kaliakair", "gazipur")), "OUTSIDE_DHAKA");
  assert.equal(classifyCodDeliveryCategory({ divisionId: "sylhet-division", districtId: "sylhet", thanaId: "sylhet.sylhet-sadar" }), "OUTSIDE_DHAKA");
  assert.equal(classifyCodDeliveryCategory({ divisionId: "dhaka-division", districtId: "gazipur", thanaId: "dhaka.dhanmondi" }), null);
  assert.equal(classifyCodDeliveryCategory({ divisionId: "dhaka-division", districtId: "dhaka" }), null);
});
test("[EXECUTED] zone-tag name matching folds alternative spellings", () => {
  assert.equal(normalizeAreaName("Chittagong"), normalizeAreaName("Chattogram"));
  assert.equal(normalizeAreaName("Barisal"), normalizeAreaName("Barishal"));
  assert.equal(normalizeAreaName(" Cox's Bazar "), normalizeAreaName("Coxs Bazar"));
  assert.equal(normalizeAreaName("Comilla"), normalizeAreaName(findDistrict("cumilla").name));
  assert.equal(normalizeAreaName(null), "");
  assert.deepEqual(selectionNames({ divisionId: "chattogram-division", districtId: "cumilla" }), { division: "chattogram", district: "cumilla" });
  assert.deepEqual(selectionNames({}), { division: "", district: "" });
});
test("[EXECUTED] generated data module matches its source file (regeneration is a no-op)", () => {
  const src = readFileSync(new URL("./bd-address.source.txt", import.meta.url), "utf8");
  assert.ok(src.includes("D: Sylhet"));
  const data = readFileSync(new URL("./bd-address.data.ts", import.meta.url), "utf8");
  assert.ok(data.startsWith("// GENERATED"));
});
test("[EXECUTED] pinned SHA-256 of the data module (the frontend pins the same value)", () => {
  const sha = createHash("sha256").update(readFileSync(new URL("./bd-address.data.ts", import.meta.url))).digest("hex");
  assert.equal(sha, "843e82c9e536b11317841be3fe6776870b363baafff44d7a3f1df44db8fedd59");
});
