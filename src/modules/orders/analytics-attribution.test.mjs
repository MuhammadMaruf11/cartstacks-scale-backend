import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isEligibleAnalyticsAttribution } from './analytics-attribution.util.ts';

const now = new Date('2026-12-12T12:00:00.000Z');
const candidate = (overrides = {}) => ({
  id: 'session-id', userId: null, lastActivityAt: new Date(now.getTime() - 60_000),
  endedAt: null, consentBasis: 'granted', ...overrides,
});

test('order attribution accepts only fresh, consented, active sessions compatible with the verified customer', () => {
  assert.equal(isEligibleAnalyticsAttribution(candidate(), now, 30), true);
  assert.equal(isEligibleAnalyticsAttribution(candidate({ consentBasis: 'not_required' }), now, 30), true);
  assert.equal(isEligibleAnalyticsAttribution(candidate({ consentBasis: 'denied' }), now, 30), false);
  assert.equal(isEligibleAnalyticsAttribution(candidate({ endedAt: new Date(now.getTime() - 1) }), now, 30), false);
  assert.equal(isEligibleAnalyticsAttribution(candidate({ lastActivityAt: new Date(now.getTime() - 31 * 60_000) }), now, 30), false);
  assert.equal(isEligibleAnalyticsAttribution(candidate({ lastActivityAt: new Date(now.getTime() - 30 * 60_000 - 1) }), now, 30), false);
  assert.equal(isEligibleAnalyticsAttribution(candidate({ lastActivityAt: new Date(now.getTime() + 1) }), now, 30), false);
  assert.equal(isEligibleAnalyticsAttribution(candidate({ consentBasis: 'denied' }), now, 30), false);
  assert.equal(isEligibleAnalyticsAttribution(candidate({ consentBasis: 'unknown' }), now, 30), false);
  assert.equal(isEligibleAnalyticsAttribution(candidate({ userId: 'another-customer' }), now, 30, 'customer'), false);
  assert.equal(isEligibleAnalyticsAttribution(candidate(), now, 30, 'customer'), false);
  assert.equal(isEligibleAnalyticsAttribution(candidate({ userId: 'customer' }), now, 30, 'customer'), true);
  assert.equal(isEligibleAnalyticsAttribution(null, now, 30), false);
  assert.equal(isEligibleAnalyticsAttribution(candidate(), now, 0), false);
});

test('checkout only resolves the opaque key in the transaction and persists server-resolved attribution', () => {
  const source = readFileSync(new URL('./orders.service.ts', import.meta.url), 'utf8');
  assert.match(source, /!opts\.dryRun\s*&&\s*!opts\.createdById\s*&&\s*dto\.analyticsSessionKey/);
  assert.match(source, /tx\.analyticsSession\.findUnique\(\{\s*where: \{ sessionKey: dto\.analyticsSessionKey \}/s);
  assert.match(source, /isEligibleAnalyticsAttribution\(session, now, tracking\.sessionTimeoutMinutes, authenticatedCustomerId\)/);
  assert.match(source, /analyticsSessionId: analyticsSessionId \?\? undefined/);
  assert.doesNotMatch(source, /analyticsSessionId:\s*dto\./);
  assert.match(source, /if \(!opts\.dryRun && !opts\.createdById && dto\.analyticsSessionKey/);
  assert.match(source, /catch \{\s*\/\/ Analytics is optional: a read or claim failure must not reject a valid checkout\./);
  assert.match(source, /this\.prisma\.\$transaction\(async \(tx\)/);
  assert.match(readFileSync(new URL('../../../prisma/schema.prisma', import.meta.url), 'utf8'), /analyticsSessionId\s+String\?/);
  const migration = readFileSync(new URL('../../../prisma/migrations/20270128030000_order_analytics_attribution/migration.sql', import.meta.url), 'utf8');
  assert.match(migration, /ON DELETE SET NULL/);
  assert.match(migration, /ADD COLUMN IF NOT EXISTS "analyticsSessionId" TEXT/);
  assert.doesNotMatch(migration, /UPDATE "orders"/);
});
