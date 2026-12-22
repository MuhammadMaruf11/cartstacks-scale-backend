import { Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { NewsletterChannel, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  MessagingService,
  PermanentSendError,
  ProviderAuthError,
  UnknownOutcomeError,
  type UnsubscribeSendOptions,
} from './messaging.service';
import { MarketingConsentService } from './marketing-consent.service';
import { decideDispatch, type ConsentStatus } from './consent.policy';
import {
  claimRecipientsSql,
  failStaleSendingSql,
  gateGroupSql,
  releaseToPendingSql,
  requeueUnhandedStaleSql,
} from './newsletter.claim-sql';
import { PlatformFeaturesService } from '../platform-features/platform-features.service';

interface Claimed {
  id: string;
  campaignId: string;
  target: string;
  subscriberId: string | null;
  attempts: number;
  /** Proof of ownership of THIS claim (see newsletter.claim-sql.ts). The id alone proves nothing. */
  claimToken: string;
  /** Manual Bulk Email entry whose consent evidence is re-checked at send time (null for other sources). */
  manualRecipientId?: string | null;
  sourceType?: string | null;
  /** Set in memory when the pause gate passed (hand-off mark written). Used for the lease check before sending. */
  gatedAt?: number;
}

interface CampaignRow {
  channel: NewsletterChannel;
  subject: string;
  body: string;
  status: string;
}

const TICK_MS = 3000;
const BATCH = 20;
const CONCURRENCY = 5;
const MAX_ATTEMPTS = 3;
const BACKOFF_MS = [60_000, 300_000]; // after attempt 1, after attempt 2
// The provider refused OUR credentials: nothing is wrong with the recipient, so wait longer (time to fix the config).
const AUTH_BACKOFF_MS = [300_000, 900_000];
const STALE_LOCK_MINUTES = 5;
// LEASE INVARIANT (stale-lock safety). A hand-off mark refreshes lockedAt; a recipient is only declared stale (and
// its outcome unknown) STALE_LOCK_MINUTES after that. The worker must therefore never START a provider conversation
// late, and must never wait on one longer than the window allows:
//   GATE_TO_SEND_MAX_MS  - longest allowed pause between the gate and the provider call (a stalled process
//                          hands the row back instead of sending late);
//   SEND_HARD_TIMEOUT_MS - the provider call is abandoned (recorded as UNKNOWN, never retried automatically)
//                          after this long, even if the SMTP library is still waiting.
// GATE_TO_SEND_MAX_MS + SEND_HARD_TIMEOUT_MS must stay well below the stale window.
const GATE_TO_SEND_MAX_MS = 60_000;
const SEND_HARD_TIMEOUT_MS = 150_000;
if (GATE_TO_SEND_MAX_MS + SEND_HARD_TIMEOUT_MS >= STALE_LOCK_MINUTES * 60_000 - 30_000)
  throw new Error('Newsletter lease invariant violated: send window must be shorter than the stale-lock window');

/**
 * Durable newsletter delivery that does NOT depend on Redis. Recipients live in PostgreSQL; this loop
 * claims small batches with `FOR UPDATE SKIP LOCKED` (so several app instances never double-claim)
 * and sends them through MessagingService. A Redis outage, a restart or a crash therefore cannot lose
 * a newsletter job: unsent recipients simply stay PENDING in the database.
 *
 * Duplicate protection: a recipient is sent only from PENDING and flips to SENDING in the same atomic
 * statement, which also issues a fresh per-claim ownership token. Every later write on the row is conditional on
 * that exact token (and status SENDING), so a worker that stalled past the stale-lock window can never send or record
 * anything for a row that was recovered or claimed again. If the process dies after the message was handed to the
 * provider (outcome unknown) the row is NOT re-sent automatically; it is marked FAILED with an explanatory reason
 * and can be retried deliberately by an admin. A row that never reached the provider simply returns to PENDING.
 *
 * Compliance (Serial 03): every claimed recipient is re-checked against the LIVE consent and suppression state
 * immediately before it is sent, so an unsubscribe that arrives after the campaign was created (even a second ago)
 * is honoured. A paused campaign's PENDING recipients are never claimed, and rows already claimed when the pause
 * happened are handed back untouched.
 */
@Injectable()
export class NewsletterDispatcher implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(NewsletterDispatcher.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly messaging: MessagingService,
    private readonly consent: MarketingConsentService,
    @Optional() private readonly features?: PlatformFeaturesService,
  ) {}

  /**
   * V1.1.0 Task 08: may NEW sends be started? Module enabled AND the operator kill switch allows it. Fail-open (a missing service or
   * an unreadable state keeps legacy behaviour). Only the claim of new work is gated: lease/stale recovery, unfinished-send
   * finalisation and maintenance still run, and nothing already queued is cancelled or deleted.
   */
  private async newWorkAllowed(): Promise<boolean> {
    if (!this.features) return true;
    try {
      return await this.features.allowsNewWork('newsletter', 'newsletter.dispatch');
    } catch {
      return true;
    }
  }

  onModuleInit() {
    if (process.env.NODE_ENV === 'test' || process.env.NEWSLETTER_DISPATCHER === 'off') return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref?.();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /** Wake the loop right after a campaign is created (otherwise it picks it up within TICK_MS). */
  kick() {
    void this.tick();
  }

  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      await this.failStaleSending();
      for (let round = 0; round < 10; round++) {
        if (!(await this.newWorkAllowed())) break;
        const batch = await this.claim();
        if (batch.length === 0) break;
        await this.process(batch);
      }
    } catch (err) {
      this.logger.error(`Newsletter dispatcher tick failed: ${err instanceof Error ? err.message : err}`);
    } finally {
      this.running = false;
    }
  }

  private async failStaleSending() {
    // Both statements clear the old claim token, which invalidates a stalled worker's claim.
    const unknown = await this.prisma.$queryRaw<{ campaignId: string }[]>(failStaleSendingSql(STALE_LOCK_MINUTES));
    const requeued = await this.prisma.$queryRaw<{ campaignId: string }[]>(requeueUnhandedStaleSql(STALE_LOCK_MINUTES));
    await this.refreshCampaigns([...new Set([...unknown, ...requeued].map((s) => s.campaignId))]);
  }

  /** Atomically claims PENDING recipients of campaigns that are NOT paused (see newsletter.claim-sql.ts). */
  private claim(): Promise<Claimed[]> {
    return this.prisma.$queryRaw<Claimed[]>(claimRecipientsSql(BATCH));
  }

  private async process(batch: Claimed[]) {
    const campaigns = new Map<string, CampaignRow>();
    const rows = await this.prisma.newsletterCampaign.findMany({
      where: { id: { in: [...new Set(batch.map((b) => b.campaignId))] } },
      select: { id: true, channel: true, subject: true, body: true, status: true },
    });
    rows.forEach((c) => campaigns.set(c.id, c));

    const sendable = await this.screen(batch, campaigns);

    for (let i = 0; i < sendable.length; i += CONCURRENCY) {
      // Pause gate + heartbeat for this group, atomically (see gateGroupSql): a pause committed after the claim and
      // after screen() is still honoured here, before anything is handed to the provider.
      const group = await this.gate(sendable.slice(i, i + CONCURRENCY), campaigns);
      // one recipient's bookkeeping problem must never stop the rest of the batch
      await Promise.all(
        group.map((r) =>
          this.sendOne(r, campaigns.get(r.campaignId)).catch((err) =>
            this.logger.error(`Newsletter recipient ${r.id} bookkeeping failed: ${err instanceof Error ? err.message : err}`),
          ),
        ),
      );
    }
    await this.refreshCampaigns([...new Set(batch.map((b) => b.campaignId))]);
  }

  /**
   * Returns the members of `group` that may be sent now. Rows of a campaign that was paused meanwhile are handed back
   * to PENDING (attempt returned) and are NOT sent. Rows whose campaign row is gone pass through: sendOne records it.
   * A message already inside its SMTP conversation when the pause commits is not recalled (nothing can recall it).
   */
  private async gate(group: Claimed[], campaigns: Map<string, CampaignRow>): Promise<Claimed[]> {
    const gated = group.filter((r) => campaigns.has(r.campaignId));
    if (gated.length === 0) return group;
    let ok: Set<string>;
    try {
      ok = new Set(
        (
          await this.prisma.$queryRaw<{ id: string }[]>(
            gateGroupSql(gated.map((r) => r.id), gated.map((r) => r.claimToken)),
          )
        ).map((x) => x.id),
      );
    } catch (err) {
      // FAIL CLOSED: if the gate cannot be evaluated nothing in this group is sent. Hand the rows back (best effort);
      // if even that fails they stay SENDING WITHOUT a hand-off mark, so the stale-lock recovery returns them to
      // PENDING (they never reached the provider; they are NOT reported as an SMTP unknown outcome).
      this.logger.error(`Newsletter pause gate failed, group not sent: ${err instanceof Error ? err.message : err}`);
      await this.release(gated);
      return group.filter((r) => !campaigns.has(r.campaignId));
    }
    // Not in `ok`: paused meanwhile, OR the claim is no longer ours (recovered / re-claimed). Either way: not sent.
    const held = gated.filter((r) => !ok.has(r.id));
    if (held.length) await this.release(held);
    const passed = group.filter((r) => !campaigns.has(r.campaignId) || ok.has(r.id));
    const at = Date.now();
    passed.forEach((r) => (r.gatedAt = at));
    return passed;
  }

  /**
   * Hands claimed-but-unsent rows back to PENDING, only while this worker still owns the claim. Never throws: a
   * failure is logged and the rows stay SENDING with no hand-off mark, which the stale-lock recovery returns to
   * PENDING later (they were never handed to the provider). Nothing here can cause a send.
   */
  private async release(rows: Claimed[]) {
    if (rows.length === 0) return;
    try {
      const released = await this.prisma.$queryRaw<{ id: string }[]>(
        releaseToPendingSql(rows.map((r) => r.id), rows.map((r) => r.claimToken)),
      );
      if (released.length !== rows.length)
        this.logger.warn(
          `Newsletter hand-back: ${released.length} of ${rows.length} row(s) released; the rest were no longer claimed by this worker (recovered or taken over) and were left untouched`,
        );
    } catch (err) {
      this.logger.error(
        `Newsletter could not hand back ${rows.length} claimed recipient(s) (they stay queued for stale-lock recovery, not sent): ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /**
   * Pause + compliance gate. Returns only the recipients that may be sent RIGHT NOW. Two batched queries for the
   * whole batch (no per-recipient lookups). Anything that is not eligible is settled here, durably, so it is
   * never retried.
   */
  private async screen(batch: Claimed[], campaigns: Map<string, CampaignRow>): Promise<Claimed[]> {
    // 1. paused after the claim: hand the rows back without consuming an attempt
    const paused = batch.filter((r) => campaigns.get(r.campaignId)?.status === 'PAUSED');
    if (paused.length) await this.release(paused);
    const live = batch.filter((r) => !paused.includes(r));
    if (live.length === 0) return [];

    // 2. live consent + suppression state
    const subIds = [...new Set(live.map((r) => r.subscriberId).filter((x): x is string => !!x))];
    const manualIds = [...new Set(live.map((r) => r.manualRecipientId).filter((x): x is string => !!x))];
    const [subs, manuals, suppressed] = await Promise.all([
      subIds.length
        ? this.prisma.subscriber.findMany({ where: { id: { in: subIds } }, select: { id: true, consentStatus: true } })
        : Promise.resolve([] as Array<{ id: string; consentStatus: ConsentStatus }>),
      manualIds.length
        ? this.prisma.newsletterManualRecipient.findMany({ where: { id: { in: manualIds } }, select: { id: true, consentStatus: true } })
        : Promise.resolve([] as Array<{ id: string; consentStatus: ConsentStatus }>),
      this.consent.suppressedKeys(
        live.flatMap((r) => {
          const c = campaigns.get(r.campaignId);
          return c ? [{ channel: c.channel, target: r.target }] : [];
        }),
      ),
    ]);
    const subMap = new Map<string, { id: string; consentStatus: ConsentStatus }>(subs.map((s) => [s.id, s]));
    const manualMap = new Map<string, { id: string; consentStatus: ConsentStatus }>(manuals.map((m) => [m.id, m]));

    const sendable: Claimed[] = [];
    const settled = new Map<string, { status: 'SUPPRESSED' | 'SKIPPED'; reason: string; rows: Claimed[] }>();
    for (const r of live) {
      const c = campaigns.get(r.campaignId);
      if (!c) {
        sendable.push(r); // sendOne records "Campaign no longer exists"
        continue;
      }
      const d = decideDispatch({
        subscriberId: r.subscriberId,
        subscriber: r.subscriberId ? (subMap.get(r.subscriberId) ?? null) : null,
        manualRecipientId: r.manualRecipientId ?? null,
        manual: r.manualRecipientId ? (manualMap.get(r.manualRecipientId) ?? null) : null,
        suppressed: suppressed.has(`${c.channel}:${r.target}`),
      });
      if (d.eligible) {
        sendable.push(r);
        continue;
      }
      const key = `${d.status}|${d.reason}`;
      const g = settled.get(key) ?? { status: d.status, reason: d.reason, rows: [] };
      g.rows.push(r);
      settled.set(key, g);
    }
    let settledCount = 0;
    for (const g of settled.values()) {
      // conditional on the exact claim: a row whose claim was lost is left to its new owner. State change + its audit
      // event are one transaction (bounded: at most one batch of rows).
      const n = await this.prisma.$transaction(async (tx) => {
        let ok = 0;
        for (const r of g.rows) {
          const res = await tx.newsletterRecipient.updateMany({
            where: { id: r.id, claimToken: r.claimToken, status: 'SENDING' },
            data: { status: g.status, lockedAt: null, claimToken: null, handoffAt: null, nextAttemptAt: null, failureReason: g.reason },
          });
          if (res.count !== 1) continue;
          ok++;
          await tx.newsletterRecipientEvent.create({
            data: {
              campaignId: r.campaignId, recipientId: r.id, type: 'NOT_SENT', fromStatus: 'SENDING', toStatus: g.status,
              attempt: r.attempts, reason: g.reason, sourceType: r.sourceType ?? null,
            },
          });
        }
        return ok;
      });
      settledCount += n;
      if (n !== g.rows.length)
        this.logger.warn(`Newsletter: ${g.rows.length - n} recipient(s) could not be settled (claim no longer held); not sent`);
    }
    if (settledCount) this.logger.log(`Newsletter: ${settledCount} recipient(s) not sent because of consent/suppression state at send time`);
    return sendable;
  }

  private async retryOrFail(
    r: Claimed,
    channel: NewsletterChannel,
    reason: string,
    backoff: number[] = BACKOFF_MS,
    finalReason: string = reason,
  ) {
    if (r.attempts < MAX_ATTEMPTS) {
      // definitely NOT sent (could not connect / rate limited / temporary SMTP error): safe to retry later
      const nextAttemptAt = new Date(Date.now() + backoff[Math.min(r.attempts - 1, backoff.length - 1)]);
      const done = await this.prisma.$transaction(async (tx) => {
        const res = await tx.newsletterRecipient.updateMany({
          where: { id: r.id, claimToken: r.claimToken, status: 'SENDING' },
          data: {
            status: 'PENDING',
            lockedAt: null,
            claimToken: null,
            handoffAt: null, // nothing was sent: this is a plain re-queue, not an unknown outcome
            failureReason: reason,
            nextAttemptAt,
          },
        });
        if (res.count !== 1) return false;
        await tx.newsletterRecipientEvent.create({
          data: {
            campaignId: r.campaignId, recipientId: r.id, type: 'RETRY_SCHEDULED', fromStatus: 'SENDING', toStatus: 'PENDING',
            attempt: r.attempts, reason: reason.slice(0, 300), sourceType: r.sourceType ?? null,
          },
        });
        return true;
      });
      if (!done) this.logger.warn(`Newsletter recipient ${r.id}: re-queue not recorded (claim no longer held)`);
    } else {
      await this.finish(r, 'FAILED', finalReason, channel);
    }
  }

  private async sendOne(r: Claimed, campaign?: CampaignRow) {
    if (!campaign) {
      await this.finish(r, 'FAILED', 'Campaign no longer exists');
      return;
    }
    if (!this.messaging.isConfigured(campaign.channel)) {
      // permanent until the operator configures the provider: do not burn retries
      await this.finish(r, 'FAILED', this.messaging.notConfiguredReason(campaign.channel), campaign.channel);
      return;
    }
    let unsubscribe: UnsubscribeSendOptions | undefined;
    if (campaign.channel === 'EMAIL') {
      const links = this.consent.buildLinks('EMAIL', r.target, r.campaignId);
      if (!links) {
        // A marketing email without a working unsubscribe link must never be sent. Configuration problem: retry
        // later (bounded) so it recovers by itself once NEWSLETTER_UNSUBSCRIBE_SECRET / WEB_APP_URL is fixed.
        await this.retryOrFail(r, campaign.channel, `Marketing email not sent: ${this.consent.unsubscribeProblem() ?? 'unsubscribe is not configured'}`);
        return;
      }
      unsubscribe = { ...links, footerAddress: this.consent.footerAddress() };
    }
    // Lease check: the pause gate marked the hand-off a moment ago. If this worker was stalled for a long time since
    // (process suspended, event loop blocked), the stale-lock recovery may already be deciding this row's fate, so it
    // is handed back instead of being sent late. Nothing was sent: the release is ownership-checked and harmless.
    if (r.gatedAt !== undefined && Date.now() - r.gatedAt > GATE_TO_SEND_MAX_MS) {
      this.logger.warn(`Newsletter recipient ${r.id}: lease expired before the provider call; handed back, not sent`);
      await this.release([r]);
      return;
    }
    let res;
    try {
      res = await this.sendWithDeadline(() =>
        this.messaging.send(campaign.channel, r.target, campaign.subject, campaign.body, unsubscribe ? { unsubscribe } : undefined),
      );
    } catch (err) {
      const reason = (err instanceof Error ? err.message : String(err)).slice(0, 500);
      if (err instanceof UnknownOutcomeError) {
        // The provider may already have the message: NEVER retry automatically (would risk a duplicate).
        await this.finish(r, 'FAILED', `Outcome unknown: ${reason}. Not re-sent automatically; retry manually if needed.`, campaign.channel, undefined, true);
      } else if (err instanceof PermanentSendError) {
        await this.finish(r, 'FAILED', reason, campaign.channel); // retrying cannot help
      } else if (err instanceof ProviderAuthError) {
        await this.retryOrFail(r, campaign.channel, reason, AUTH_BACKOFF_MS, `${reason}. Fix the provider credentials, then use "Retry failed".`);
      } else {
        await this.retryOrFail(r, campaign.channel, reason);
      }
      return;
    }
    // The provider accepted it. Record that durably; a transient DB error must not leave the row
    // in SENDING (which would later be reported as "unknown") so retry the write a few times.
    let lastErr: unknown;
    for (let i = 0; i < 3; i++) {
      try {
        if (!(await this.finish(r, 'SENT', null, campaign.channel, res.providerMessageId)))
          // The provider accepted the message but this worker no longer owned the claim, so it must NOT overwrite
          // whatever the new owner / recovery recorded. Log it loudly for an operator (ids only, no address).
          this.logger.error(
            `Newsletter recipient ${r.id}: message ACCEPTED by the provider (id ${res.providerMessageId ?? 'n/a'}) but the claim was lost before the result could be recorded; result not written`,
          );
        return;
      } catch (err) {
        lastErr = err;
        await new Promise((ok) => setTimeout(ok, 200 * (i + 1)));
      }
    }
    throw lastErr;
  }

  /**
   * The provider call is only STOPPED BEING AWAITED after SEND_HARD_TIMEOUT_MS: nothing cancels it (nodemailer offers no
   * abort), so it may still run and the message may be accepted later. It is reported as an UNKNOWN outcome, never
   * retried automatically, and if the late call finishes its result is ignored (the claim token was already cleared by
   * the UNKNOWN write). An administrator then resolves it from evidence (resolveUnknownOutcome).
   */
  private sendWithDeadline<T>(fn: () => Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new UnknownOutcomeError(`no answer from the mail provider within ${SEND_HARD_TIMEOUT_MS / 1000}s; the provider call was NOT cancelled (it cannot be) and may still complete`)),
        SEND_HARD_TIMEOUT_MS,
      );
      timer.unref?.();
    });
    return Promise.race([fn(), deadline]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  /**
   * Writes the final state of a recipient, ONLY while this worker still owns the claim (exact token, status
   * SENDING). Returns false (and writes nothing, not even the contact's delivery status) when the claim was lost.
   */
  private async finish(
    r: Claimed,
    status: 'SENT' | 'FAILED',
    reason: string | null,
    channel?: NewsletterChannel,
    providerMessageId?: string,
    outcomeUnknown = false,
  ): Promise<boolean> {
    const type = status === 'SENT' ? 'ACCEPTED' : outcomeUnknown ? 'UNKNOWN_OUTCOME' : 'FAILED';
    const recorded = await this.prisma.$transaction(async (tx) => {
      const res = await tx.newsletterRecipient.updateMany({
        where: { id: r.id, claimToken: r.claimToken, status: 'SENDING' },
        data: {
          status,
          lockedAt: null,
          claimToken: null,
          failureReason: reason,
          sentAt: status === 'SENT' ? new Date() : null,
          providerMessageId: providerMessageId ?? null,
          outcomeUnknown,
        },
      });
      if (res.count !== 1) return false;
      await tx.newsletterRecipientEvent.create({
        data: {
          campaignId: r.campaignId, recipientId: r.id, type, fromStatus: 'SENDING', toStatus: status, attempt: r.attempts,
          reason: reason ? reason.slice(0, 300) : null, providerMessageId: providerMessageId ?? null, sourceType: r.sourceType ?? null,
        },
      });
      return true;
    });
    if (!recorded) {
      if (status !== 'SENT') this.logger.warn(`Newsletter recipient ${r.id}: ${status} not recorded (claim no longer held)`);
      return false;
    }
    if (r.subscriberId && channel) {
      const f = channel === 'EMAIL' ? 'email' : channel === 'WHATSAPP' ? 'whatsapp' : 'sms';
      await this.prisma.subscriber
        .update({
          where: { id: r.subscriberId },
          data: { [`${f}Status`]: status, [`${f}StatusAt`]: new Date(), [`${f}Error`]: reason } as Prisma.SubscriberUpdateInput,
        })
        .catch(() => undefined); // the contact may have been deleted meanwhile
    }
    return true;
  }

  /**
   * Counters are RECOUNTED from the rows (never incremented), so they cannot drift. A paused campaign keeps its
   * PAUSED status (only its counters move); suppressed recipients are a deliberate outcome, not an error.
   */
  async refreshCampaigns(ids: string[]) {
    for (const id of ids) {
      const g = await this.prisma.newsletterRecipient.groupBy({ by: ['status'], where: { campaignId: id }, _count: { _all: true } });
      const n = (s: string) => g.find((x) => x.status === s)?._count._all ?? 0;
      const open = n('PENDING') + n('SENDING');
      const errors = n('FAILED') + n('SKIPPED');
      const prev = open === 0 ? await this.prisma.newsletterCampaign.findUnique({ where: { id }, select: { status: true } }) : null;
      await this.prisma.newsletterCampaign.updateMany({
        where: { id, status: { not: 'PAUSED' } },
        data: {
          sentCount: n('SENT'),
          failedCount: errors,
          status: open > 0 ? 'PROCESSING' : errors > 0 ? 'COMPLETED_WITH_ERRORS' : 'COMPLETED',
          completedAt: open > 0 ? null : new Date(),
        },
      });
      await this.prisma.newsletterCampaign.updateMany({
        where: { id, status: 'PAUSED' },
        data: { sentCount: n('SENT'), failedCount: errors },
      });
      // execution finished (running -> done): one audit record per run, counts only
      if (prev && (prev.status === 'PENDING' || prev.status === 'PROCESSING'))
        await this.consent.recordAudit({
          actorId: null, action: 'newsletter.campaign.finished', module: 'newsletter', entityId: id,
          after: { sent: n('SENT'), failed: errors, suppressed: n('SUPPRESSED') },
        });
    }
  }
}
