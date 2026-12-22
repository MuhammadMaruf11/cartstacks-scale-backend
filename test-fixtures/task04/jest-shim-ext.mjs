// Task 05 offline harness ONLY: scripts/lib/jest-shim.mjs + the mock helpers the existing job specs use (mock*Once, mockRejectedValue, toHaveBeenCalledWith).
// 12CF-Final: a MINIMAL Jest-compatible runner (describe / it / test / expect / beforeEach / afterEach / jest.fn) for the PURE *.util.spec.ts
// files, used ONLY because real Jest could not be installed in the verification environment. It is NOT Jest: results from it are reported
// as "executed with the shim", never as a Jest pass. Specs that import Nest / Prisma / decorators cannot load here and are reported NOT RUN.
// Usage: node --import ./scripts/lib/register-ts-resolver.mjs scripts/lib/jest-shim.mjs <spec.ts> [...]
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import path from "node:path";
const suites = []; let cur = { name: "", tests: [], before: [], after: [], children: [] }; const root = cur;
globalThis.describe = (name, fn) => { const s = { name, tests: [], before: [...cur.before], after: [...cur.after], children: [], parent: cur }; cur.children.push(s); const prev = cur; cur = s; fn(); cur = prev; };
globalThis.it = globalThis.test = (name, fn) => cur.tests.push({ name, fn });
globalThis.it.each = globalThis.test.each = (rows) => (name, fn) => rows.forEach((r, i) => cur.tests.push({ name: `${name} #${i}`, fn: () => fn(...(Array.isArray(r) ? r : [r])) }));
globalThis.beforeEach = (fn) => cur.before.push(fn); globalThis.afterEach = (fn) => cur.after.push(fn);
globalThis.beforeAll = (fn) => cur.before.push(fn);
const calls = (f) => f.mock.calls;
globalThis.jest = { fn: (impl = () => undefined) => { const once = []; const f = (...a) => { f.mock.calls.push(a); return once.length ? once.shift()(...a) : f._impl(...a); }; f.mock = { calls: [] }; f._impl = impl; f.mockResolvedValue = (v) => { f._impl = async () => v; return f; }; f.mockReturnValue = (v) => { f._impl = () => v; return f; }; f.mockImplementation = (i) => { f._impl = i; return f; }; f.mockImplementationOnce = (i) => { once.push(i); return f; }; f.mockResolvedValueOnce = (v) => { once.push(async () => v); return f; }; f.mockRejectedValue = (e) => { f._impl = async () => { throw e; }; return f; }; f.mockRejectedValueOnce = (e) => { once.push(async () => { throw e; }); return f; }; f.mockReturnValueOnce = (v) => { once.push(() => v); return f; }; f.getMockImplementation = () => f._impl; f.mockClear = () => { f.mock.calls.length = 0; return f; }; return f; }, spyOn: () => globalThis.jest.fn(), clearAllMocks() {}, resetAllMocks() {}, useFakeTimers() {}, useRealTimers() {} };
const matchers = (a, neg) => {
  const chk = (fn, msg) => { let ok = true; try { fn(); } catch { ok = false; } if (neg ? ok : !ok) throw new assert.AssertionError({ message: `${neg ? "not " : ""}${msg}` }); };
  return {
    toBe: (b) => chk(() => assert.strictEqual(a, b), `toBe ${JSON.stringify(b)} (got ${JSON.stringify(a)})`),
    toEqual: (b) => b && b.__ac ? chk(() => assert.ok(b.__ac.every((x) => a.some((y) => JSON.stringify(y) === JSON.stringify(x)))), 'arrayContaining') : chk(() => assert.deepEqual(JSON.parse(JSON.stringify(a ?? null)), JSON.parse(JSON.stringify(b ?? null))), `toEqual ${JSON.stringify(b)} (got ${JSON.stringify(a)})`),
    toStrictEqual: (b) => chk(() => assert.deepStrictEqual(a, b), `toStrictEqual`),
    toBeNull: () => chk(() => assert.strictEqual(a, null), "toBeNull"), toBeUndefined: () => chk(() => assert.strictEqual(a, undefined), "toBeUndefined"),
    toBeDefined: () => chk(() => assert.notStrictEqual(a, undefined), "toBeDefined"), toBeTruthy: () => chk(() => assert.ok(a), "toBeTruthy"), toBeFalsy: () => chk(() => assert.ok(!a), "toBeFalsy"),
    toContain: (b) => chk(() => assert.ok(a.includes(b)), `toContain ${JSON.stringify(b)}`), toHaveLength: (n) => chk(() => assert.strictEqual(a.length, n), `toHaveLength ${n} (got ${a?.length})`),
    toMatch: (r) => chk(() => assert.match(String(a), r instanceof RegExp ? r : new RegExp(String(r).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))), `toMatch ${r}`),
    toBeGreaterThan: (n) => chk(() => assert.ok(a > n), `> ${n}`), toBeGreaterThanOrEqual: (n) => chk(() => assert.ok(a >= n), `>= ${n}`), toBeLessThan: (n) => chk(() => assert.ok(a < n), `< ${n}`), toBeLessThanOrEqual: (n) => chk(() => assert.ok(a <= n), `<= ${n}`),
    toBeCloseTo: (n, d = 2) => chk(() => assert.ok(Math.abs(a - n) < 10 ** -d / 2), "toBeCloseTo"),
    toMatchObject: (b) => chk(() => { const sub = (x, y) => Object.entries(y).every(([k, v]) => v && typeof v === "object" && !Array.isArray(v) ? sub(x?.[k], v) : (Array.isArray(v) ? JSON.stringify(x?.[k]) === JSON.stringify(v) : x?.[k] === v)); assert.ok(sub(a, b)); }, "toMatchObject"),
    toThrow: (m) => chk(() => { let t = null; try { a(); } catch (e) { t = e; } assert.ok(t, "did not throw"); if (m instanceof RegExp) assert.match(String(t.message), m); else if (typeof m === "string") assert.ok(String(t.message).includes(m)); else if (typeof m === "function") assert.ok(t instanceof m); }, "toThrow"),
    toHaveBeenCalledWith: (...x) => chk(() => assert.ok(calls(a).some((c) => { try { assert.deepEqual(JSON.parse(JSON.stringify(c)), JSON.parse(JSON.stringify(x))); return true; } catch { return false; } })), 'toHaveBeenCalledWith'),
    toHaveBeenCalled: () => chk(() => assert.ok(calls(a).length > 0), "toHaveBeenCalled"), toHaveBeenCalledTimes: (n) => chk(() => assert.strictEqual(calls(a).length, n), `toHaveBeenCalledTimes ${n}`),
    toHaveProperty: (k) => chk(() => assert.ok(a && k in a), `toHaveProperty ${k}`), toBeInstanceOf: (c) => chk(() => assert.ok(a instanceof c), "toBeInstanceOf"),
  };
};
globalThis.expect = (a) => { const m = matchers(a, false); m.not = matchers(a, true); m.resolves = new Proxy({}, { get: (_, k) => async (...x) => matchers(await a, false)[k](...x) }); m.rejects = { toBeInstanceOf: async (c) => { let t = null; try { await a; } catch (e) { t = e; } assert.ok(t instanceof c, "did not reject with the class"); }, toThrow: async (x) => { let t = null; try { await a; } catch (e) { t = e; } assert.ok(t, "did not reject"); if (x instanceof RegExp) assert.match(String(t.message), x); } }; return m; };
globalThis.expect.any = (c) => ({ __any: c }); globalThis.expect.objectContaining = (o) => o; globalThis.expect.arrayContaining = (o) => ({ __ac: o });

async function run(s, prefix) { let pass = 0, fail = 0; const out = [];
  for (const t of s.tests) { try { for (const b of s.before) await b(); await t.fn(); for (const b of s.after) await b(); pass++; } catch (e) { fail++; out.push(`  FAIL ${prefix}${t.name}: ${String(e.message).split("\n")[0].slice(0, 160)}`); } }
  for (const c of s.children) { const r = await run(c, `${prefix}${c.name} > `); pass += r.pass; fail += r.fail; out.push(...r.out); }
  return { pass, fail, out }; }
let totalPass = 0, totalFail = 0, notRun = [];
for (const file of process.argv.slice(2)) {
  cur = root; root.tests = []; root.children = []; root.before = []; root.after = [];
  try { await import(pathToFileURL(path.resolve(file)).href + `?x=${Math.random()}`); } catch (e) { notRun.push(`${file}: ${String(e.message).split("\n")[0].slice(0, 110)}`); continue; }
  const r = await run(root, ""); totalPass += r.pass; totalFail += r.fail; console.log(`${r.fail ? "FAIL" : "ok  "} ${file} pass=${r.pass} fail=${r.fail}`); r.out.forEach((l) => console.log(l));
}
notRun.forEach((n) => console.log(`NOT RUN ${n}`));
console.log(`SHIM TOTAL pass=${totalPass} fail=${totalFail} notRun=${notRun.length}`);
process.exit(totalFail ? 1 : 0);
