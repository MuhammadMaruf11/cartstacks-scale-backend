import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeCampaignFilter, resolveVisitorRetentionCutoff, visitorRetentionConfirmation, visitorRetentionDays } from './visitor-retention.policy.ts';

const now = new Date('2027-12-12T12:00:00.000Z');

test('retention is explicitly bounded and configurable', () => {
  assert.equal(visitorRetentionDays(undefined), 365);
  assert.equal(visitorRetentionDays('30'), 30);
  assert.throws(() => visitorRetentionDays('29'), /between 30 and 3650/);
  assert.throws(() => visitorRetentionDays('nonsense'), /between 30 and 3650/);
});

test('retention cutoff defaults to policy boundary and can only be older', () => {
  const cutoff = resolveVisitorRetentionCutoff(undefined, now, 365);
  assert.equal(cutoff.toISOString(), '2026-12-12T12:00:00.000Z');
  assert.equal(resolveVisitorRetentionCutoff('2026-01-01T00:00:00.000Z', now, 365).toISOString(), '2026-01-01T00:00:00.000Z');
  assert.throws(() => resolveVisitorRetentionCutoff('2027-12-11T00:00:00.000Z', now, 365), /configured retention age/);
  assert.throws(() => resolveVisitorRetentionCutoff('not-a-date', now, 365), /valid ISO date-time/);
  assert.throws(() => resolveVisitorRetentionCutoff('2026-02-30T00:00:00Z', now, 365), /valid ISO date-time/);
});

test('campaign filters normalize safely and cleanup confirmation binds cutoff, campaign and counts', () => {
  assert.equal(normalizeCampaignFilter(' Spring Sale '), 'spring sale');
  assert.equal(normalizeCampaignFilter(undefined), null);
  assert.throws(() => normalizeCampaignFilter('bad\nvalue'), /safe characters/);
  const counts = { visitors: 2, sessions: 3, pageViews: 4, events: 5 };
  const a = visitorRetentionConfirmation(now, 'spring sale', counts);
  assert.equal(a, visitorRetentionConfirmation(now, 'spring sale', counts));
  assert.notEqual(a, visitorRetentionConfirmation(now, null, counts));
  assert.notEqual(a, visitorRetentionConfirmation(now, 'spring sale', { ...counts, events: 6 }));
});
