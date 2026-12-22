# AGENTS.md: project rules for CartStacks Scale (backend)

> Status: compiled on 2026-12-21 from the owner's written task instructions, because no earlier AGENTS.md or CLAUDE.md
> was present in the supplied project. It is not a recovery of an earlier file. Pending owner review.

## 1. Architecture first
Before changing code, analyse the impact: which modules, contracts, data and runtime behaviour are affected.
Do not perform unrelated refactoring. Consolidation and fix tasks do not add features.

## 2. Backward compatibility
Preserve existing behaviour: routes, DTOs, response shapes, setting keys, queue payloads, business workflows and
frontend-facing contracts. Do not unintentionally disable a module. A breaking change needs explicit approval first.

## 3. Authentication isolation
Admin and Customer authentication contexts stay isolated. Do not change JWT, cookie, session, CSRF or OAuth behaviour
unless the task requires it and it is approved.

## 4. Inventory, orders and money
Product Variation stock increment and decrement, and order-driven stock deduction and restoration, must keep working.
Payment, COD, refund, accounting and invoice behaviour must stay unchanged unless the change is approved.

## 5. Cross-module consumers
Before changing a shared service, setting, type or payload, find every consumer (controllers, processors, workers,
scripts, frontend-facing endpoints) and check each one.

## 6. Tests
Add or update regression tests with each change. Do not weaken or delete tests. Do not claim success without actually
running them. Report mock or stub results separately from real infrastructure results, and state what was not verified.

## 7. Data and secrets
Do not reset, drop or truncate the database, modify production data, or run migrations or credential migrations without
explicit approval. Never commit real keys or credentials. Stop and report a conflict instead of guessing.
