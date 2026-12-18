// PHASE 11EK - platform rules (create + edit). Run: node --import ./scripts/lib/register-ts-resolver.mjs --test <this file>
import test from "node:test";
import assert from "node:assert/strict";
import {
  decidePlatformChange, resolveCreatePlatform, websiteConversionBlocker, generatedPlatformOrderId, PLATFORM_CHANGE_STATUSES,
} from "./order-platform-rules.util.ts";

const web = (x = {}) => ({ kind: "WEBSITE", status: "PENDING", paymentStatus: "UNPAID", hasInvoice: false, paymentCount: 0, sourcePlatform: "BIKUBUY", sourceName: null, ...x });
const tp = (x = {}) => ({ kind: "THIRD_PARTY", status: "PENDING", paymentStatus: "UNPAID", hasInvoice: false, paymentCount: 0, sourcePlatform: "OTHER", sourceName: "Daraz", externalOrderId: "DRZ-1", ...x });

// ------------------------------------------------------------------------------------ R1 website is locked
test("R1: a website order cannot move to any other platform (every channel, in every status)", () => {
  for (const status of ["PENDING", "CONFIRMED", "SHIPPED", "COMPLETED", "CANCELLED"]) {
    for (const p of ["FACEBOOK", "INSTAGRAM", "WHATSAPP", "TIKTOK", "WEBSITE", "OTHER"]) {
      const v = decidePlatformChange(web({ status }), { sourcePlatform: p, sourceName: "Daraz" });
      assert.equal(v.code, "WEBSITE_PLATFORM_LOCKED", `${status}/${p}`);
      assert.equal(v.decision.action, "NONE");
      assert.ok(v.problems.length === 1);
    }
  }
  // a name change alone is a platform change too
  assert.equal(decidePlatformChange(web(), { sourceName: "Daraz" }).code, "WEBSITE_PLATFORM_LOCKED");
});

test("R1: re-submitting the website order's own values is fine (an unchanged form)", () => {
  assert.deepEqual(decidePlatformChange(web(), { sourcePlatform: "BIKUBUY" }), { decision: { action: "NONE" }, problems: [] });
  assert.deepEqual(decidePlatformChange(web(), {}), { decision: { action: "NONE" }, problems: [] });
  // a legacy staff-entered website order keeps its old channel and may re-submit it unchanged
  assert.deepEqual(decidePlatformChange(web({ sourcePlatform: "FACEBOOK", sourceName: "Facebook" }), { sourcePlatform: "FACEBOOK", sourceName: " facebook " }), { decision: { action: "NONE" }, problems: [] });
  // ... but it can not be moved either, not even to Website
  assert.equal(decidePlatformChange(web({ sourcePlatform: "FACEBOOK", sourceName: "Facebook" }), { sourcePlatform: "BIKUBUY" }).code, "WEBSITE_PLATFORM_LOCKED");
});

// ------------------------------------------------------------------------------------ R2 third-party -> third-party
test("R2: third-party -> another third-party platform is allowed while PENDING / CONFIRMED, with identity flag", () => {
  for (const status of PLATFORM_CHANGE_STATUSES) {
    const v = decidePlatformChange(tp({ status }), { sourcePlatform: "OTHER", sourceName: "Pickaboo" });
    assert.deepEqual(v.decision, { action: "RETARGET", sourcePlatform: "OTHER", sourceName: "Pickaboo", identityChanged: true });
    assert.deepEqual(v.problems, []);
  }
  // channel-only change keeps the platform identity
  const ch = decidePlatformChange(tp(), { sourcePlatform: "FACEBOOK" });
  assert.deepEqual(ch.decision, { action: "RETARGET", sourcePlatform: "FACEBOOK", sourceName: "Daraz", identityChanged: false });
  // letter-case / spacing variants of the same name are the same identity
  const same = decidePlatformChange(tp(), { sourcePlatform: "WEBSITE", sourceName: "  daraz " });
  assert.equal(same.decision.identityChanged, false);
  // social channels default their name
  const fb = decidePlatformChange(tp({ sourceName: null }), { sourcePlatform: "FACEBOOK" });
  assert.equal(fb.decision.sourceName, "Facebook");
});

test("R2: refused once packing started, when deleted/offloaded, with a bad name, a bad channel or no platform order id", () => {
  for (const status of ["PROCESSING", "READY_TO_SHIP", "SHIPPED", "COMPLETED", "CANCELLED", "RETURNED"]) {
    const v = decidePlatformChange(tp({ status }), { sourcePlatform: "OTHER", sourceName: "Pickaboo" });
    assert.equal(v.code, "PLATFORM_CHANGE_NOT_ALLOWED", status);
    assert.match(v.problems[0], new RegExp(status));
  }
  assert.equal(decidePlatformChange(tp({ deleted: true }), { sourceName: "Pickaboo" }).code, "PLATFORM_CHANGE_NOT_ALLOWED");
  assert.equal(decidePlatformChange(tp({ offloaded: true }), { sourceName: "Pickaboo" }).code, "PLATFORM_CHANGE_NOT_ALLOWED");
  assert.equal(decidePlatformChange(tp(), { sourceName: "x" }).code, "INVALID_PLATFORM");
  assert.equal(decidePlatformChange(tp(), { sourceName: "bad\nname" }).code, "INVALID_PLATFORM");
  assert.equal(decidePlatformChange(tp(), { sourcePlatform: "AMAZON" }).code, "INVALID_PLATFORM");
  assert.equal(decidePlatformChange(tp({ externalOrderId: "" }), { sourceName: "Pickaboo" }).code, "PLATFORM_CHANGE_NOT_ALLOWED");
  // an unchanged request is never blocked by the status gate
  assert.deepEqual(decidePlatformChange(tp({ status: "SHIPPED" }), { sourcePlatform: "OTHER", sourceName: "Daraz" }), { decision: { action: "NONE" }, problems: [] });
});

// ------------------------------------------------------------------------------------ R3 conversion
test("R3: third-party -> Website needs explicit confirmation", () => {
  const v = decidePlatformChange(tp(), { sourcePlatform: "BIKUBUY" });
  assert.equal(v.code, "CONFIRM_CONVERSION");
  assert.equal(v.decision.action, "NONE");
  const ok = decidePlatformChange(tp(), { sourcePlatform: "BIKUBUY", confirmConvertToWebsite: true });
  assert.deepEqual(ok, { decision: { action: "CONVERT_TO_WEBSITE" }, problems: [] });
  assert.equal(decidePlatformChange(tp({ status: "CONFIRMED" }), { sourcePlatform: "BIKUBUY", confirmConvertToWebsite: true }).decision.action, "CONVERT_TO_WEBSITE");
});

test("R3: conversion is blocked by status, payment, invoice, deletion and offloading - each with its own reason", () => {
  const go = (x) => decidePlatformChange(tp(x), { sourcePlatform: "BIKUBUY", confirmConvertToWebsite: true });
  for (const status of ["PROCESSING", "READY_TO_SHIP", "SHIPPED", "COMPLETED", "CANCELLED"]) {
    assert.equal(go({ status }).code, "CONVERSION_NOT_ALLOWED", status);
  }
  assert.match(go({ paymentStatus: "PAID" }).problems[0], /payment is already recorded/);
  assert.match(go({ paymentCount: 1 }).problems[0], /payment is already recorded/);
  assert.match(go({ hasInvoice: true }).problems[0], /invoice/);
  assert.match(go({ deleted: true }).problems[0], /restore it first/);
  assert.match(go({ offloaded: true }).problems[0], /offloaded/);
  assert.equal(websiteConversionBlocker(web()), "This order is already a website order");
  assert.equal(websiteConversionBlocker(tp()), null);
});

test("R3: the confirmation flag cannot be replaced by anything truthy", () => {
  for (const flag of [undefined, false, "true", 1, null]) {
    assert.equal(decidePlatformChange(tp(), { sourcePlatform: "BIKUBUY", confirmConvertToWebsite: flag }).code, "CONFIRM_CONVERSION");
  }
});

// ------------------------------------------------------------------------------------ create
test("create: Website -> a website order with no external platform data", () => {
  assert.deepEqual(resolveCreatePlatform({ sourcePlatform: "BIKUBUY" }), { problems: [], kind: "WEBSITE" });
  const bad = resolveCreatePlatform({ sourcePlatform: "BIKUBUY", sourceName: "Daraz", sourceUrl: "https://x.com", externalOrderId: "A1" });
  assert.equal(bad.problems.length, 3);
});

test("create: third-party channels need a valid name; social channels default it; unknown channels are refused", () => {
  assert.deepEqual(resolveCreatePlatform({ sourcePlatform: "OTHER", sourceName: "Daraz" }), { problems: [], kind: "THIRD_PARTY", sourcePlatform: "OTHER", sourceName: "Daraz" });
  assert.deepEqual(resolveCreatePlatform({ sourcePlatform: "WHATSAPP" }), { problems: [], kind: "THIRD_PARTY", sourcePlatform: "WHATSAPP", sourceName: "WhatsApp" });
  assert.deepEqual(resolveCreatePlatform({ sourcePlatform: "tiktok", sourceName: "  TikTok   Shop " }).sourceName, "TikTok Shop");
  assert.match(resolveCreatePlatform({ sourcePlatform: "OTHER" }).problems[0], /Enter the platform name/);
  assert.match(resolveCreatePlatform({ sourcePlatform: "OTHER", sourceName: "x" }).problems[0], /3-60 characters/);
  assert.match(resolveCreatePlatform({ sourcePlatform: "AMAZON", sourceName: "Amazon" }).problems[0], /must be Website or one of/);
  assert.match(resolveCreatePlatform({}).problems[0], /Select the platform/);
});

test("generated platform order id is stable in shape and distinct per call", () => {
  const d = new Date(Date.UTC(2026, 10, 22, 10, 5, 9));
  assert.match(generatedPlatformOrderId(d, () => 0), /^MANUAL-20261122100509-0000$/);
  const ids = new Set(Array.from({ length: 50 }, () => generatedPlatformOrderId(d)));
  assert.ok(ids.size > 40);
  assert.ok([...ids].every((i) => /^MANUAL-\d{14}-[0-9A-Z]{4}$/.test(i) && i.length <= 120));
});
