// MP12-A: Bangladesh address dataset correction & verification (exact counts, relationships, stable ids, BE/FE parity).
//   Pure data tests - no database, no network.  Shared verbatim between backend and frontend except the three path constants.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { BD_DIVISIONS, BD_DISTRICTS, BD_THANAS } from "./bd-address.data.ts";

const DATA_FILE = new URL("./bd-address.data.ts", import.meta.url);
const LEGACY = JSON.parse(readFileSync(new URL("./bd-address.legacy-ids.json", import.meta.url), "utf8"));
// Pinned SHA-256 of bd-address.data.ts. The backend and frontend tests MUST pin the same value (byte-identical copies).
const PINNED_SHA256 = "843e82c9e536b11317841be3fe6776870b363baafff44d7a3f1df44db8fedd59";

// district id -> [division name, upazila count, metro/city thana count]. Upazila counts are the BBS-census 495 total split by district;
// see docs/MP12A-bd-address-verification.md for what is verified against which source and what is not.
const EXPECTED = {
  Barishal: { barguna: [6, 0], barishal: [10, 4], bhola: [7, 0], jhalokati: [4, 0], patuakhali: [8, 0], pirojpur: [7, 0] },
  Chattogram: { bandarban: [7, 0], brahmanbaria: [9, 0], chandpur: [8, 0], chattogram: [15, 15], "coxs-bazar": [9, 0], cumilla: [17, 0], feni: [6, 0], khagrachhari: [9, 0], lakshmipur: [5, 0], noakhali: [9, 0], rangamati: [10, 0] },
  Dhaka: { dhaka: [5, 50], faridpur: [9, 0], gazipur: [5, 6], gopalganj: [5, 0], kishoreganj: [13, 0], madaripur: [5, 0], manikganj: [7, 0], munshiganj: [6, 0], narayanganj: [5, 2], narsingdi: [6, 0], rajbari: [5, 0], shariatpur: [6, 0], tangail: [12, 0] },
  Khulna: { bagerhat: [9, 0], chuadanga: [4, 0], jashore: [8, 0], jhenaidah: [6, 0], khulna: [9, 8], kushtia: [6, 0], magura: [4, 0], meherpur: [3, 0], narail: [3, 0], satkhira: [7, 0] },
  Mymensingh: { jamalpur: [7, 0], mymensingh: [13, 0], netrokona: [10, 0], sherpur: [5, 0] },
  Rajshahi: { bogura: [12, 0], chapainawabganj: [5, 0], joypurhat: [5, 0], naogaon: [11, 0], natore: [7, 0], pabna: [9, 0], rajshahi: [9, 4], sirajganj: [9, 0] },
  Rangpur: { dinajpur: [13, 0], gaibandha: [7, 0], kurigram: [9, 0], lalmonirhat: [5, 0], nilphamari: [6, 0], panchagarh: [5, 0], rangpur: [8, 0], thakurgaon: [5, 0] },
  Sylhet: { habiganj: [9, 0], moulvibazar: [7, 0], sunamganj: [12, 0], sylhet: [13, 5] },
};
const upazilas = BD_THANAS.filter((t) => t.type === "upazila");
const metros = BD_THANAS.filter((t) => t.type === "metro-thana");

test("exact counts: 8 divisions, 64 districts, 495 upazilas, 94 metropolitan thanas (kept separate)", () => {
  assert.equal(BD_DIVISIONS.length, 8);
  assert.equal(BD_DISTRICTS.length, 64);
  assert.equal(upazilas.length, 495);
  assert.equal(metros.length, 94);
  assert.equal(BD_THANAS.length, 589);
  assert.ok(BD_THANAS.every((t) => t.type === "upazila" || t.type === "metro-thana"));
});
test("division names and per-division district/upazila counts", () => {
  assert.deepEqual(BD_DIVISIONS.map((d) => d.name).sort(), Object.keys(EXPECTED).sort());
  const want = { Barishal: [6, 42], Chattogram: [11, 104], Dhaka: [13, 89], Khulna: [10, 59], Mymensingh: [4, 35], Rajshahi: [8, 67], Rangpur: [8, 58], Sylhet: [4, 41] };
  for (const dv of BD_DIVISIONS) {
    const ds = BD_DISTRICTS.filter((d) => d.divisionId === dv.id);
    const ids = new Set(ds.map((d) => d.id));
    assert.deepEqual([ds.length, upazilas.filter((u) => ids.has(u.districtId)).length], want[dv.name], dv.name);
  }
});
test("every district sits in the right division and has exactly the expected upazila / metro-thana count (no fixed minimum rule)", () => {
  const divName = new Map(BD_DIVISIONS.map((d) => [d.id, d.name]));
  const seen = new Set();
  for (const d of BD_DISTRICTS) {
    const hit = Object.entries(EXPECTED).find(([, m]) => d.id in m);
    assert.ok(hit, `unexpected district ${d.id}`);
    assert.equal(divName.get(d.divisionId), hit[0], `${d.id} division`);
    const [u, m] = hit[1][d.id];
    assert.equal(upazilas.filter((t) => t.districtId === d.id).length, u, `${d.id} upazilas`);
    assert.equal(metros.filter((t) => t.districtId === d.id).length, m, `${d.id} metro thanas`);
    seen.add(d.id);
  }
  assert.equal(seen.size, 64);
  // Districts legitimately have as few as 3 upazilas; every district has at least one entry and nothing else is assumed.
  assert.ok(BD_DISTRICTS.every((d) => BD_THANAS.some((t) => t.districtId === d.id)));
});
test("no duplicate ids anywhere; no duplicate names within a district or division/district name set", () => {
  for (const arr of [BD_DIVISIONS, BD_DISTRICTS, BD_THANAS]) assert.equal(new Set(arr.map((x) => x.id)).size, arr.length);
  assert.equal(new Set(BD_DISTRICTS.map((d) => d.name.toLowerCase())).size, 64);
  assert.equal(new Set(BD_DIVISIONS.map((d) => d.name.toLowerCase())).size, 8);
  for (const d of BD_DISTRICTS) {
    const names = BD_THANAS.filter((t) => t.districtId === d.id).map((t) => t.name.toLowerCase());
    assert.equal(new Set(names).size, names.length, `duplicate name in ${d.id}`);
  }
  // an upazila name may repeat across districts only with different ids (e.g. Sadar, Bandar) - ids are namespaced by district
  const bad = upazilas.filter((u) => !u.id.startsWith(`${u.districtId}.`));
  assert.deepEqual(bad, []);
  assert.ok(BD_THANAS.every((t) => t.name === t.name.trim() && t.name.length > 1 && /^[a-z0-9-]+\.[a-z0-9-]+$/.test(t.id)));
});
test("district -> division and upazila -> district -> division relationships are total and consistent", () => {
  const dist = new Map(BD_DISTRICTS.map((d) => [d.id, d]));
  const div = new Map(BD_DIVISIONS.map((d) => [d.id, d]));
  for (const t of BD_THANAS) {
    const d = dist.get(t.districtId);
    assert.ok(d, `${t.id} orphan district`);
    assert.ok(div.get(d.divisionId), `${t.id} orphan division`);
  }
  for (const d of BD_DISTRICTS) assert.ok(div.has(d.divisionId), d.id);
  // spot checks of named upazilas against their district and division
  const chain = (id) => { const t = BD_THANAS.find((x) => x.id === id); const d = dist.get(t.districtId); return [div.get(d.divisionId).name, d.name]; };
  assert.deepEqual(chain("madaripur.dasar"), ["Dhaka", "Madaripur"]);
  assert.deepEqual(chain("coxs-bazar.eidgaon"), ["Chattogram", "Cox's Bazar"]);
  assert.deepEqual(chain("sunamganj.madhyanagar"), ["Sylhet", "Sunamganj"]);
  assert.deepEqual(chain("sunamganj.dakshin-sunamganj"), ["Sylhet", "Sunamganj"]);
  assert.deepEqual(chain("sylhet.dakshin-surma"), ["Sylhet", "Sylhet"]);
  assert.deepEqual(chain("mymensingh.tarakanda"), ["Mymensingh", "Mymensingh"]);
});
test("MP12-A correction: the 495th upazila (Dasar, Madaripur) is present; Dakshin Sunamganj is now Shantiganj under its legacy id", () => {
  const dasar = BD_THANAS.find((t) => t.id === "madaripur.dasar");
  assert.deepEqual(dasar, { id: "madaripur.dasar", name: "Dasar", districtId: "madaripur", type: "upazila" });
  const sg = BD_THANAS.find((t) => t.id === "sunamganj.dakshin-sunamganj");
  assert.equal(sg.name, "Shantiganj");
  assert.ok(!BD_THANAS.some((t) => t.name === "Dakshin Sunamganj"));
  assert.deepEqual(BD_THANAS.filter((t) => t.districtId === "madaripur").map((t) => t.name).sort(), ["Dasar", "Kalkini", "Madaripur Sadar", "Rajoir", "Shibchar"]);
});
test("stable ids: every id issued by the accepted MP12 dataset still exists with the same parent and type", () => {
  assert.equal(LEGACY.divisions.length, 8);
  assert.equal(LEGACY.districts.length, 64);
  assert.equal(LEGACY.thanas.length, 588);
  const ids = new Set(BD_THANAS.map((t) => t.id));
  for (const id of LEGACY.thanas) assert.ok(ids.has(id), `legacy thana id removed: ${id}`);
  assert.deepEqual(LEGACY.divisions, BD_DIVISIONS.map((d) => d.id));
  assert.deepEqual(LEGACY.districts, BD_DISTRICTS.map((d) => d.id));
  const added = BD_THANAS.map((t) => t.id).filter((id) => !LEGACY.thanas.includes(id));
  assert.deepEqual(added, ["madaripur.dasar"]);
});
test("backend/frontend parity: data module is byte-identical (same pinned SHA-256 in both repos)", () => {
  const sha = createHash("sha256").update(readFileSync(DATA_FILE)).digest("hex");
  assert.equal(sha, PINNED_SHA256);
  assert.ok(readFileSync(DATA_FILE, "utf8").startsWith("// GENERATED"));
});
