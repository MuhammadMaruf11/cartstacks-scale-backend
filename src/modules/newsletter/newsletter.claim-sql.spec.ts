// STATIC contract of the dispatcher SQL text (it inspects the statements, it does not execute them: execution needs a
// real PostgreSQL, see scripts/newsletter/verify-dispatcher-claim.mjs). Guards against someone re-introducing an
// id-only (ownerless) write on a claimed recipient.
import { flattenSql } from '../../../test/helpers/fake-prisma';
import {
  claimRecipientsSql,
  failStaleSendingSql,
  gateGroupSql,
  releaseToPendingSql,
  requeueUnhandedStaleSql,
} from './newsletter.claim-sql';

const text = (sql: unknown) => flattenSql(sql).text.replace(/\s+/g, ' ');

describe('newsletter claim SQL contract (static)', () => {
  it('the claim issues a fresh token per row, clears the hand-off mark and returns the token', () => {
    const t = text(claimRecipientsSql(20));
    expect(t).toContain('"claimToken" = gen_random_uuid()::text');
    expect(t).toContain('"handoffAt" = NULL');
    expect(t).toMatch(/RETURNING .*r\."claimToken"/);
    expect(t).toContain('FOR UPDATE OF nr SKIP LOCKED');
    expect(t).toContain("c.status <> 'PAUSED'");
  });
  it('the pause gate requires the exact token, SENDING status and a non-paused campaign, and marks the hand-off', () => {
    const t = text(gateGroupSql(['a'], ['t']));
    expect(t).toContain('r."claimToken" = v.token');
    expect(t).toContain("r.status = 'SENDING'");
    expect(t).toContain("c.status <> 'PAUSED'");
    expect(t).toContain('"handoffAt" = now()');
    expect(t).not.toMatch(/WHERE r\.id IN/); // never id alone
    expect(flattenSql(gateGroupSql(['a', 'b'], ['t1', 't2'])).values).toEqual([['a', 'b'], ['t1', 't2']]);
  });
  it('the hand-back requires the exact token and ends the claim', () => {
    const t = text(releaseToPendingSql(['a'], ['t']));
    expect(t).toContain('r."claimToken" = v.token');
    expect(t).toContain("r.status = 'SENDING'");
    expect(t).toContain('"claimToken" = NULL');
    expect(t).toContain('GREATEST(r.attempts - 1, 0)');
    expect(t).not.toMatch(/WHERE r\.id IN/);
  });
  it('both stale-recovery statements invalidate the old token; handed-off rows are unknown, never-handed rows are re-queued', () => {
    const unknown = text(failStaleSendingSql(5));
    expect(unknown).toContain('"claimToken" = NULL');
    expect(unknown).toContain('"outcomeUnknown" = true');
    expect(unknown).toContain('"handoffAt" IS NOT NULL OR "claimToken" IS NULL');
    const requeue = text(requeueUnhandedStaleSql(5));
    expect(requeue).toContain('"claimToken" = NULL');
    expect(requeue).toContain("status = 'PENDING'");
    expect(requeue).toContain('"handoffAt" IS NULL AND "claimToken" IS NOT NULL');
    expect(requeue).not.toContain('"outcomeUnknown" = true');
  });
});
