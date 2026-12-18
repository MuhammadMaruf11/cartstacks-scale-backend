// Run with: npm run test:questions-cr01
// (plain Node: node --import ./scripts/lib/register-ts-resolver.mjs --test src/modules/questions/questions-cr01.test.mjs)
// Client Review Mini Phase 01: pure validation rules + source-level wiring of permissions, DTOs, schema and migration.
// No database and no Nest: the behaviour of QuestionsService itself is covered by questions.service.spec.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import {
  isReservedAskerName, cleanQuestionText, cleanAskerName, validateAsk,
  QUESTION_MIN_LENGTH, QUESTION_MAX_LENGTH, ASKER_NAME_MAX_LENGTH, ADMIN_FAQ_ASKER_NAME,
} from "./questions.util.ts";
import { PERMISSION_CATALOG, DEFAULT_ROLE_PERMISSIONS } from "../rbac/permission-catalog.ts";

const read = (p) => readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8");
const controller = read("src/modules/questions/questions.controller.ts");
const dto = read("src/modules/questions/dto/question.dto.ts");
const service = read("src/modules/questions/questions.service.ts");
const schema = read("prisma/schema.prisma");

// ----------------------------------------------------------------------------------------------- validation rules
test("reserved names: the shop's own names are refused however they are spaced or cased", () => {
  for (const n of ["Bikubuy Team", "bikubuy team", "BIKUBUY  TEAM", "Bikubuy-Team!", "bikubuy", "Bikubuy Support", "Bikubuy Admin"]) {
    assert.equal(isReservedAskerName(n), true, n);
  }
  assert.equal(isReservedAskerName(ADMIN_FAQ_ASKER_NAME), true, "the name admin FAQs use must be reserved");
});

test("reserved names: ordinary names (including ones that merely contain the word) are allowed", () => {
  for (const n of ["Rahim K.", "Nusrat", "Bikubuy Fan", "Team Rahim", "তানভীর", "O'Neil"]) {
    assert.equal(isReservedAskerName(n), false, n);
  }
});

test("cleanQuestionText: strips control and zero-width characters, normalises newlines, collapses blank runs", () => {
  assert.equal(cleanQuestionText("Is\u0000 it\u200B ok?"), "Is it ok?");
  assert.equal(cleanQuestionText("a\r\nb\rc"), "a\nb\nc");
  assert.equal(cleanQuestionText("a\n\n\n\n\nb"), "a\n\nb");
  assert.equal(cleanQuestionText("  hello  "), "hello");
  assert.equal(cleanQuestionText("keep\ttabs"), "keep\ttabs");
  assert.equal(cleanQuestionText("মেয়েদের সাইজ কত?"), "মেয়েদের সাইজ কত?", "non-Latin text is untouched");
});

test("cleanAskerName: one line, single spaces", () => {
  assert.equal(cleanAskerName("  Rahim \n  K. "), "Rahim K.");
});

test("validateAsk: length boundaries (question 10..500, name 2..60)", () => {
  const name = "Rahim K.";
  assert.equal(validateAsk({ question: "x".repeat(QUESTION_MIN_LENGTH - 1), name }).ok, false);
  assert.equal(validateAsk({ question: "x".repeat(QUESTION_MIN_LENGTH), name }).ok, true);
  assert.equal(validateAsk({ question: "x".repeat(QUESTION_MAX_LENGTH), name }).ok, true);
  assert.equal(validateAsk({ question: "x".repeat(QUESTION_MAX_LENGTH + 1), name }).ok, false);
  const q = "Is this jacket waterproof?";
  assert.equal(validateAsk({ question: q, name: "R" }).ok, false);
  assert.equal(validateAsk({ question: q, name: "Ra" }).ok, true);
  assert.equal(validateAsk({ question: q, name: "n".repeat(ASKER_NAME_MAX_LENGTH) }).ok, true);
  assert.equal(validateAsk({ question: q, name: "n".repeat(ASKER_NAME_MAX_LENGTH + 1) }).ok, false);
});

test("validateAsk: length is judged AFTER cleaning, so invisible padding cannot satisfy the minimum", () => {
  const r = validateAsk({ question: "ok?" + "\u200B".repeat(30), name: "Rahim" });
  assert.equal(r.ok, false);
  const ws = validateAsk({ question: "   ?   ", name: "Rahim" });
  assert.equal(ws.ok, false);
});

test("validateAsk: returns the cleaned values and a customer-readable message", () => {
  const ok = validateAsk({ question: "  Is it waterproof?\r\n", name: " Rahim  K. " });
  assert.deepEqual(ok, { ok: true, question: "Is it waterproof?", name: "Rahim K." });
  const bad = validateAsk({ question: "Is it waterproof?", name: "Bikubuy Team" });
  assert.equal(bad.ok, false);
  assert.match(bad.message, /different name/);
});

// ----------------------------------------------------------------------------------------------- permissions
/** The decorator block + signature of one controller handler, found by its method name. */
function handler(name) {
  const m = controller.match(new RegExp(`((?:\\s*@[^\\n]+\\n)+)\\s*${name}\\(`));
  assert.ok(m, `handler ${name} not found`);
  return m[1];
}

test("permissions: submitting is public (guests allowed), rate-limited, with the OPTIONAL guard", () => {
  const d = handler("ask");
  assert.match(d, /@Public\(\)/);
  assert.match(d, /@Throttle\(/);
  assert.match(d, /@UseGuards\(OptionalJwtAuthGuard\)/);
  assert.match(d, /@Post\('public'\)/);
  assert.doesNotMatch(d, /@Roles|@RequirePermissions/, "a customer must not need an admin role or permission to ask");
});

test("permissions: the identity of a signed-in asker comes from the JWT, not from the body", () => {
  assert.match(controller, /@CurrentUser\('id'\) userId/);
  assert.match(controller, /this\.questions\.ask\(dto, userId \? \{ id: userId, email: userEmail \} : null\)/);
  assert.doesNotMatch(dto.split("export class AdminQuestionsQueryDto")[0].split("// Customer submission")[1], /askerUserId|customerId|userId/);
});

test("permissions: every admin route is role-gated AND permission-gated, and none is public", () => {
  assert.match(handler("listAdmin"), /@RequirePermissions\('questions\.view'\)/);
  for (const h of ["create", "update", "remove"]) {
    const d = handler(h);
    assert.match(d, /@Roles\(Role\.SUPER_ADMIN, Role\.ADMIN, Role\.STAFF\)/, h);
    assert.match(d, /@RequirePermissions\('questions\.manage'\)/, h);
    assert.doesNotMatch(d, /@Public/, h);
  }
  const code = controller.replace(/\/\/.*$/gm, ""); // comments may mention @Public()
  assert.equal((code.match(/@Public\(\)/g) ?? []).length, 2, "only the two storefront routes are public");
});

test("permissions: the keys exist and STAFF may view but not manage by default", () => {
  const keys = PERMISSION_CATALOG.map((p) => p.key);
  assert.ok(keys.includes("questions.view") && keys.includes("questions.manage"));
  assert.ok(DEFAULT_ROLE_PERMISSIONS.staff.includes("questions.view"));
  assert.ok(!DEFAULT_ROLE_PERMISSIONS.staff.includes("questions.manage"));
  assert.ok(DEFAULT_ROLE_PERMISSIONS.admin.includes("questions.manage"));
});

// ----------------------------------------------------------------------------------------------- DTO surface
test("DTO: the customer submission can not carry source, status or an answer", () => {
  const ask = dto.slice(dto.indexOf("export class AskQuestionDto"), dto.indexOf("export class AdminQuestionsQueryDto"));
  for (const f of ["source", "status", "answer", "answeredById"]) {
    assert.doesNotMatch(ask, new RegExp(`\\b${f}\\??:`), `AskQuestionDto must not declare ${f}`);
  }
  assert.match(ask, /@MinLength\(10/);
  assert.match(ask, /@MaxLength\(500\)/);
});

test("DTO: admin create/update can not set source either (the server stamps ADMIN_FAQ)", () => {
  const admin = dto.slice(dto.indexOf("export class AdminCreateQuestionDto"));
  assert.doesNotMatch(admin, /\bsource\??:/);
});

test("DTO: list filters accept only the QuestionSource enum", () => {
  assert.equal((dto.match(/@IsEnum\(QuestionSource\)\s+source\?: QuestionSource;/g) ?? []).length, 2);
});

// ----------------------------------------------------------------------------------------------- service source checks
test("service: the public list never selects the asker's e-mail or account", () => {
  const pub = service.slice(service.indexOf("async listPublic"), service.indexOf("async ask("));
  assert.doesNotMatch(pub, /askerEmail: true|askerUserId: true/);
  assert.match(pub, /source: true/);
  assert.match(pub, /status: QuestionStatus\.APPROVED/);
});

test("service: ask() writes source CUSTOMER / status PENDING and create() writes ADMIN_FAQ", () => {
  const ask = service.slice(service.indexOf("async ask("), service.indexOf("// ---------------------------------------------------------- admin"));
  assert.match(ask, /source: QuestionSource\.CUSTOMER,\s+status: QuestionStatus\.PENDING/);
  assert.match(service.slice(service.indexOf("async create(")), /source: QuestionSource\.ADMIN_FAQ/);
  assert.doesNotMatch(service.slice(service.indexOf("async update("), service.indexOf("async remove(")), /source:/, "update() must never change the source");
});

// ----------------------------------------------------------------------------------------------- schema + migration
test("schema: QuestionSource enum, CUSTOMER default, nullable asker link that survives user deletion", () => {
  assert.match(schema, /enum QuestionSource \{\s+ADMIN_FAQ\s+CUSTOMER\s+\}/);
  assert.match(schema, /source\s+QuestionSource @default\(CUSTOMER\)/);
  assert.match(schema, /askerUserId\s+String\?/);
  assert.match(schema, /onDelete: SetNull\)\s+\n/);
  assert.match(schema, /questionsAsked Question\[\]\s+@relation\("QuestionAsker"\)/);
});

test("migration: additive only, with a conservative backfill", () => {
  const dir = new URL("../../../prisma/migrations/", import.meta.url);
  const name = readdirSync(dir).find((n) => n.endsWith("_question_source_and_asker"));
  assert.ok(name, "migration folder missing");
  const sql = readFileSync(new URL(`${name}/migration.sql`, dir), "utf8");
  const code = sql.replace(/--.*$/gm, "");
  // "ON DELETE SET NULL" is a foreign-key action, not a row deletion: remove it before looking for destructive statements
  assert.doesNotMatch(code.replace(/ON DELETE SET NULL/g, ""), /\bDROP\b|\bDELETE\b|\bTRUNCATE\b|ALTER COLUMN|RENAME/i);
  assert.match(code, /CREATE TYPE "QuestionSource" AS ENUM \('ADMIN_FAQ', 'CUSTOMER'\)/);
  assert.match(code, /ADD COLUMN "source" "QuestionSource" NOT NULL DEFAULT 'CUSTOMER'/);
  assert.match(code, /ADD COLUMN "askerUserId" TEXT/);
  assert.match(code, /ON DELETE SET NULL/);
  // backfill: ONLY rows that look exactly like an admin "Add FAQ" row
  const upd = code.slice(code.search(/^UPDATE "questions"/m));
  assert.match(upd, /"askerName" = 'Bikubuy Team'/);
  assert.match(upd, /"askerEmail" IS NULL/);
  assert.match(upd, /"answer" IS NOT NULL/);
  assert.match(upd, /INTERVAL '-60 seconds' AND INTERVAL '60 seconds'/);
  assert.equal((code.match(/^UPDATE\b/gm) ?? []).length, 1, "exactly one data statement (the backfill)");
  // the reserved name in SQL must be the same string the app writes
  assert.equal(ADMIN_FAQ_ASKER_NAME, "CartStacks Scale Team");
});
