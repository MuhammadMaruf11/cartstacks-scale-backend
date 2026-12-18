import test from "node:test";
import assert from "node:assert/strict";
import { CODE128_PATTERNS, encodeCode128, code128Symbols, isCode128Encodable } from "./code128.util.ts";
import { encodeQr, qrByteCapacity, qrFits, QR_MAX_BYTES } from "./qr.util.ts";

// ------------------------------------------------------------------------------------------------ Code 128
test("code128: table is well formed (107 patterns, unique, 11 modules each, stop = 13)", () => {
  assert.equal(CODE128_PATTERNS.length, 107);
  assert.equal(new Set(CODE128_PATTERNS).size, 107);
  CODE128_PATTERNS.forEach((p, i) => {
    const sum = [...p].reduce((a, b) => a + Number(b), 0);
    assert.equal(sum, i === 106 ? 13 : 11, `pattern ${i}`);
  });
});

// A tiny independent decoder: patterns -> symbol values -> checksum -> text.
function decode(widths) {
  const w = widths.join("");
  const inverse = new Map(CODE128_PATTERNS.map((p, i) => [p, i]));
  const syms = [];
  for (let i = 0; i < w.length; ) {
    const len = i + 7 === w.length ? 7 : 6;
    const v = inverse.get(w.slice(i, i + len));
    assert.notEqual(v, undefined, `unknown pattern at ${i}`);
    syms.push(v);
    i += len;
  }
  assert.equal(syms.at(-1), 106);
  const start = syms[0];
  const data = syms.slice(1, -2);
  const check = syms.at(-2);
  assert.equal((start + data.reduce((a, v, k) => a + v * (k + 1), 0)) % 103, check, "checksum");
  return data.map((v) => (start === 104 ? String.fromCharCode(v + 32) : String(v).padStart(2, "0"))).join("");
}

test("code128: round-trips real-looking order and tracking numbers", () => {
  for (const t of ["BKB-2026-000123", "690073940852586", "DEX-BDN-0115315196", "a", "Hello World 123", "12345678", "1234567", "~ `"]) {
    assert.equal(decode(encodeCode128(t)), t);
  }
});

test("code128: even all-digit values use the compact code set C, others code set B", () => {
  assert.equal(code128Symbols("12345678")[0], 105);
  assert.equal(code128Symbols("1234567")[0], 104);
  assert.equal(code128Symbols("AB12")[0], 104);
});

test("code128: refuses anything it cannot encode instead of encoding something else", () => {
  for (const bad of ["", "ঢাকা", "tab\t", "é"]) {
    assert.equal(isCode128Encodable(bad), false);
    assert.throws(() => encodeCode128(bad));
  }
});

// ------------------------------------------------------------------------------------------------ QR
test("qr: sizes follow the version and finder/timing patterns are in place", () => {
  const sizes = new Set();
  for (const len of [1, 14, 20, 32, 46, 60, 84, 100, 140, 170, 213]) {
    const m = encodeQr("x".repeat(len));
    const n = m.length;
    sizes.add(n);
    assert.equal(m.every((r) => r.length === n), true);
    assert.equal((n - 17) % 4, 0);
    // finder pattern ring at the three corners
    for (const [r0, c0] of [[0, 0], [0, n - 7], [n - 7, 0]]) {
      for (let i = 0; i < 7; i++) {
        assert.equal(m[r0][c0 + i], true);
        assert.equal(m[r0 + 6][c0 + i], true);
        assert.equal(m[r0 + i][c0], true);
        assert.equal(m[r0 + i][c0 + 6], true);
      }
      assert.equal(m[r0 + 1][c0 + 1], false);
      assert.equal(m[r0 + 3][c0 + 3], true);
    }
    // timing pattern
    for (let i = 8; i < n - 8; i++) assert.equal(m[6][i], i % 2 === 0);
    assert.equal(m[n - 8][8], true); // dark module
  }
  assert.ok(sizes.size >= 8, "several versions were exercised");
});

test("qr: deterministic, capacity limits are enforced", () => {
  assert.deepEqual(encodeQr("BKB-2026-000123"), encodeQr("BKB-2026-000123"));
  assert.equal(QR_MAX_BYTES, 213);
  assert.equal(qrByteCapacity(1), 14);
  assert.equal(qrFits("x".repeat(213)), true);
  assert.equal(qrFits("x".repeat(214)), false);
  assert.throws(() => encodeQr("x".repeat(214)));
  assert.throws(() => encodeQr(""));
  // multi-byte characters count as bytes, not characters
  assert.equal(qrFits("ঢ".repeat(72)), false);
  assert.equal(qrFits("ঢ".repeat(71)), true);
});
