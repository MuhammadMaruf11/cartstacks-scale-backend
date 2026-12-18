import { Prisma } from '@prisma/client';

/**
 * The single definition of the dispatcher's SQL. The dispatcher runs these statements, and
 * scripts/newsletter/verify-dispatcher-claim.mjs runs the very same statements against a real PostgreSQL, so what
 * is verified is what ships.
 *
 * CLAIM OWNERSHIP. Claiming a recipient generates a fresh random `claimToken` (gen_random_uuid(), built in since
 * PostgreSQL 13) for that row and returns it. Every later statement on the row (gate, hand-back, settle, retry,
 * final status) is conditional on the exact token AND on status = 'SENDING', so a worker whose claim was recovered
 * (token cleared) or replaced (new token) can neither send nor overwrite anything. The recipient id alone is never
 * proof of ownership.
 *
 * AUDIT. Every statement that changes a recipient's state inserts its append-only event row (newsletter_recipient_events)
 * in the SAME statement (data-modifying CTE), so a state change and its history commit or roll back together.
 */

/**
 * Claims up to `batch` PENDING recipients that are due, of campaigns that are NOT paused, and flips them to SENDING
 * in one statement, with a NEW claim token and no hand-off mark. `FOR UPDATE OF nr SKIP LOCKED` makes concurrent
 * workers/instances take DISJOINT rows.
 */
export const claimRecipientsSql = (batch: number) => Prisma.sql`
      /* newsletter:claim */
      WITH claimed AS (
        UPDATE newsletter_recipients r
           SET status = 'SENDING', "lockedAt" = now(), attempts = r.attempts + 1,
               "claimToken" = gen_random_uuid()::text, "handoffAt" = NULL, "updatedAt" = now()
         WHERE r.id IN (
           SELECT nr.id FROM newsletter_recipients nr
             JOIN newsletter_campaigns c ON c.id = nr."campaignId"
            WHERE nr.status = 'PENDING' AND c.status <> 'PAUSED'
              AND (nr."nextAttemptAt" IS NULL OR nr."nextAttemptAt" <= now())
            ORDER BY nr."campaignId", nr.id
            LIMIT ${batch}
            FOR UPDATE OF nr SKIP LOCKED)
        RETURNING r.id, r."campaignId", r.target, r."subscriberId", r."manualRecipientId", r."sourceType", r.attempts, r."claimToken"),
      ev AS (
        INSERT INTO newsletter_recipient_events ("campaignId", "recipientId", type, "fromStatus", "toStatus", attempt, "sourceType")
        SELECT "campaignId", id, 'CLAIMED', 'PENDING', 'SENDING', attempts, "sourceType" FROM claimed)
      SELECT id, "campaignId", target, "subscriberId", "manualRecipientId", "sourceType", attempts, "claimToken" FROM claimed`;

/**
 * Restart / crash recovery, part 1: a recipient left in SENDING for longer than `minutes` whose message MAY have
 * reached the provider (hand-off mark set, or a row claimed by a build that did not record one). Its outcome is
 * UNKNOWN: FAILED + outcomeUnknown, NEVER re-sent automatically (it could be delivered twice). The claim token is
 * cleared, which invalidates the old worker's claim. An admin can retry it deliberately.
 */
export const failStaleSendingSql = (minutes: number) => Prisma.sql`
      /* newsletter:stale-unknown */
      WITH u AS (
        UPDATE newsletter_recipients
           SET status = 'FAILED', "outcomeUnknown" = true, "claimToken" = NULL, "updatedAt" = now(),
               "failureReason" = 'Outcome unknown after a server restart. Not re-sent automatically to avoid a duplicate; check the provider, then retry if needed.'
         WHERE status = 'SENDING' AND "lockedAt" < now() - (${minutes} * interval '1 minute')
           AND ("handoffAt" IS NOT NULL OR "claimToken" IS NULL)
        RETURNING id, "campaignId", attempts, "sourceType"),
      ev AS (
        INSERT INTO newsletter_recipient_events ("campaignId", "recipientId", type, "fromStatus", "toStatus", attempt, reason, "sourceType")
        SELECT "campaignId", id, 'UNKNOWN_OUTCOME', 'SENDING', 'FAILED', attempts,
               'Stale claim recovered after the hand-off mark was set: the provider may have accepted the message', "sourceType" FROM u)
      SELECT "campaignId" FROM u`;

/**
 * Crash recovery, part 2: a stale SENDING row that carries a token but NO hand-off mark was never handed to the
 * mail provider (the worker stopped or could not hand it back). It is not an SMTP "unknown": it returns to PENDING
 * with its attempt returned, and the old token is cleared so the old worker can no longer act on it.
 */
export const requeueUnhandedStaleSql = (minutes: number) => Prisma.sql`
      /* newsletter:stale-requeue */
      WITH u AS (
        UPDATE newsletter_recipients
           SET status = 'PENDING', "lockedAt" = NULL, "claimToken" = NULL, attempts = GREATEST(attempts - 1, 0), "updatedAt" = now(),
               "failureReason" = 'A worker stopped before this message was handed to the mail provider; it was not sent and is queued again.'
         WHERE status = 'SENDING' AND "lockedAt" < now() - (${minutes} * interval '1 minute')
           AND "handoffAt" IS NULL AND "claimToken" IS NOT NULL
        RETURNING id, "campaignId", attempts, "sourceType"),
      ev AS (
        INSERT INTO newsletter_recipient_events ("campaignId", "recipientId", type, "fromStatus", "toStatus", attempt, reason, "sourceType")
        SELECT "campaignId", id, 'REQUEUED', 'SENDING', 'PENDING', attempts,
               'Stale claim recovered before hand-off: not sent, queued again', "sourceType" FROM u)
      SELECT "campaignId" FROM u`;

/**
 * Pause gate + ownership check + hand-off mark, run for each group IMMEDIATELY before its e-mails are handed to the
 * provider. One atomic statement; it returns ONLY the rows that (a) still carry the caller's exact token, (b) are
 * still SENDING and (c) belong to a campaign that is not paused right now. For those it refreshes `lockedAt` and
 * sets `handoffAt`. Rows that are not returned must NOT be sent. The one boundary that cannot be closed: a pause
 * that commits while a message is already inside the SMTP conversation does not recall that message.
 */
export const gateGroupSql = (ids: string[], tokens: string[]) => Prisma.sql`
      /* newsletter:gate */
      WITH h AS (
        UPDATE newsletter_recipients r
           SET "lockedAt" = now(), "handoffAt" = now(), "updatedAt" = now()
          FROM newsletter_campaigns c, unnest(${ids}::text[], ${tokens}::text[]) AS v(id, token)
         WHERE r.id = v.id AND r."claimToken" = v.token AND r.status = 'SENDING'
           AND c.id = r."campaignId" AND c.status <> 'PAUSED'
        RETURNING r.id, r."campaignId", r.attempts, r."sourceType"),
      ev AS (
        INSERT INTO newsletter_recipient_events ("campaignId", "recipientId", type, "fromStatus", "toStatus", attempt, "sourceType")
        SELECT "campaignId", id, 'HANDED_OFF', 'SENDING', 'SENDING', attempts, "sourceType" FROM h)
      SELECT id FROM h`;

/**
 * Hands claimed-but-unsent rows back: only rows still carrying the caller's exact token and still SENDING (a row
 * re-claimed by another worker has a different token and is never touched). Back to PENDING, claim ended, and the
 * attempt taken by the claim is returned. Returns the ids actually released so the caller can verify the count.
 */
export const releaseToPendingSql = (ids: string[], tokens: string[]) => Prisma.sql`
      /* newsletter:release */
      WITH u AS (
        UPDATE newsletter_recipients r
           SET status = 'PENDING', "lockedAt" = NULL, "claimToken" = NULL, "handoffAt" = NULL,
               attempts = GREATEST(r.attempts - 1, 0), "updatedAt" = now()
          FROM unnest(${ids}::text[], ${tokens}::text[]) AS v(id, token)
         WHERE r.id = v.id AND r."claimToken" = v.token AND r.status = 'SENDING'
        RETURNING r.id, r."campaignId", r.attempts, r."sourceType"),
      ev AS (
        INSERT INTO newsletter_recipient_events ("campaignId", "recipientId", type, "fromStatus", "toStatus", attempt, reason, "sourceType")
        SELECT "campaignId", id, 'RELEASED', 'SENDING', 'PENDING', attempts,
               'Handed back before the provider hand-off (paused or gate unavailable): not sent', "sourceType" FROM u)
      SELECT id FROM u`;
