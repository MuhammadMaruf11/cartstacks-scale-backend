import test from "node:test";
import assert from "node:assert/strict";
import {
  BIKUBUY_PLATFORM_KEY, cleanPlatformName, normalizePlatformKey, normalizePlatformOrderId, platformIdentityKey,
  resolveOrderIdentity, courierView, withOrderIdentity,
} from "./order-platform.util.ts";

test("platform spelling variants collapse to one key (so one external order cannot exist once per spelling)", () => {
  for (const v of ["Daraz", "daraz", " DARAZ ", "Daraz", "daraz\t"]) assert.equal(normalizePlatformKey(v), "daraz");
  assert.equal(normalizePlatformKey("Facebook  Shop"), "facebook-shop");
  assert.equal(normalizePlatformKey("facebook_shop"), "facebook-shop");
  assert.equal(normalizePlatformKey("Facebook Shop"), normalizePlatformKey(" facebook   shop "));
  assert.notEqual(normalizePlatformKey("Daraz BD"), normalizePlatformKey("Daraz"));
});

test("unusable platform names / order ids normalise to empty", () => {
  for (const bad of ["", "   ", null, undefined, 5, "a\u0000b", "x\ny"]) {
    assert.equal(normalizePlatformKey(bad), "");
    assert.equal(cleanPlatformName(bad), "");
  }
  assert.equal(normalizePlatformOrderId("  \t"), "");
  assert.equal(normalizePlatformOrderId("A\u0007B"), "");
  assert.equal(normalizePlatformOrderId(null), "");
});

test("platform order id keeps its case and is trimmed; numbers are accepted; length is capped at 120", () => {
  assert.equal(normalizePlatformOrderId("  Dz-AbC-1 "), "Dz-AbC-1");
  assert.notEqual(normalizePlatformOrderId("AbC"), normalizePlatformOrderId("abc"));
  assert.equal(normalizePlatformOrderId(12345), "12345");
  assert.equal(normalizePlatformOrderId("x".repeat(500)).length, 120);
  assert.equal(cleanPlatformName("y".repeat(200)).length, 60);
});

test("identity key joins the normalised platform and the exact order id", () => {
  assert.equal(platformIdentityKey("Daraz", " 1001 "), platformIdentityKey(" daraz", "1001"));
  assert.notEqual(platformIdentityKey("Daraz", "1001"), platformIdentityKey("Daraz", "1002"));
  assert.notEqual(platformIdentityKey("Daraz", "1001"), platformIdentityKey("Pickaboo", "1001"));
  assert.notEqual(platformIdentityKey("Daraz", "AB"), platformIdentityKey("Daraz", "ab"));
});

test("website (Bikubuy) order: platform Bikubuy, platform order id = internal number, external number kept, derived", () => {
  const id = resolveOrderIdentity({ orderNumber: "BK-1001", externalOrderNumber: null, importSource: null });
  assert.deepEqual(id, {
    platformName: "Bikubuy", platformKey: BIKUBUY_PLATFORM_KEY, platformOrderId: "BK-1001", orderNumber: "BK-1001",
    externalOrderNumber: null, kind: "WEBSITE", derived: true,
  });
  assert.equal(resolveOrderIdentity({ orderNumber: "BK-2", creationChannel: "ADMIN" }).kind, "WEBSITE");
  assert.equal(resolveOrderIdentity({ orderNumber: "BK-2", externalOrderNumber: "EXT-9" }).externalOrderNumber, "EXT-9");
});

test("legacy third-party order (no stored platform id): derived from importSource + externalOrderId", () => {
  const id = resolveOrderIdentity({ orderNumber: "BK-7", importSource: "Daraz BD", externalOrderId: "DZ-55", externalOrderNumber: "DZ-55" });
  assert.equal(id.kind, "THIRD_PARTY");
  assert.equal(id.platformName, "Daraz BD");
  assert.equal(id.platformKey, "daraz-bd");
  assert.equal(id.platformOrderId, "DZ-55");
  assert.equal(id.orderNumber, "BK-7");
  assert.equal(id.externalOrderNumber, "DZ-55");
  assert.equal(id.derived, true);
});

test("11EE third-party order: stored platformOrderId wins and is not marked derived; internal and external numbers stay separate", () => {
  const id = resolveOrderIdentity({ orderNumber: "BK-8", externalOrderNumber: "FB-ORD-3", importSource: "Facebook shop", externalOrderId: "OLD", platformId: "p1", platformOrderId: "FB-ORD-3" });
  assert.equal(id.platformOrderId, "FB-ORD-3");
  assert.equal(id.derived, false);
  assert.notEqual(id.orderNumber, id.platformOrderId);
});

test("channel THIRD_PARTY without importSource falls back to sourceName, then to a neutral label; never invents an id", () => {
  assert.equal(resolveOrderIdentity({ orderNumber: "BK-9", creationChannel: "THIRD_PARTY", sourceName: "Shop X" }).platformName, "Shop X");
  const none = resolveOrderIdentity({ orderNumber: "BK-9", creationChannel: "THIRD_PARTY" });
  assert.equal(none.platformName, "Unknown platform");
  assert.equal(none.platformOrderId, "BK-9");
});

test("courier-compatible view: all null by default, mapped names otherwise (no courier call anywhere)", () => {
  assert.deepEqual(courierView({}), { courierName: null, consignmentId: null, trackingNumber: null, trackingUrl: null, courierStatus: null, syncedAt: null });
  const c = courierView({ courierName: "Pathao", courierConsignmentId: "C1", trackingNumber: "T1", trackingUrl: "https://t/1", courierStatus: "picked" });
  assert.equal(c.consignmentId, "C1");
  assert.equal(c.trackingNumber, "T1");
});

test("withOrderIdentity only adds keys and never changes existing ones", () => {
  const row = { id: "o1", orderNumber: "BK-1", total: 100, importSource: null };
  const out = withOrderIdentity(row);
  assert.equal(out.id, "o1");
  assert.equal(out.total, 100);
  assert.equal(out.identity.platformName, "Bikubuy");
  assert.equal(out.courier.trackingNumber, null);
});
