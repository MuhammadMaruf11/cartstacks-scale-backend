/* eslint-disable @typescript-eslint/no-unsafe-assignment */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomBytes } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { normalizeEmail } from '../../common/utils/contact.util';
import { MarketingConsentService } from '../newsletter/marketing-consent.service';
import { MessagingService, PermanentSendError, ProviderAuthError, TemporarySendError, UnknownOutcomeError } from '../newsletter/messaging.service';
import { safeError } from '../abandoned-carts/abandoned-cart.dispatcher';
import { retryDelayMs, type SnapshotLine } from '../abandoned-carts/abandoned-cart.policy';
import { generateRecoveryToken, hashRecoveryToken } from '../abandoned-carts/abandoned-cart.token';
import { IncompleteCheckoutService } from './incomplete-checkout.service';
import { IncompleteCheckoutSettingsService } from './incomplete-checkout.settings.service';
import {
  cooldownUntil,
  decideSend,
  isExpired,
  isInactive,
  nextDueAfterActivity,
  nextEmailAfterSend,
  type ConsentState,
} from './incomplete-checkout.policy';
import { PlatformFeaturesService } from '../platform-features/platform-features.service';

const TICK_MS = 60_000; // one cheap database pass a minute; no Redis, no tight polling
const FIRST_TICK_MS = 50_000;
const CLAIM_BATCH = 1; // one row at a time: a claim's lease only covers that row's own pre-send work
const MAX_SENDS_PER_TICK = 50;
const CLAIM_LEASE_MS = 2 * 60_000;
const SEND_LEASE_MS = 3 * 60_000;
const HEARTBEAT_MS = 30_000;
const LEGACY_STALE_MS = 15 * 60_000;
const FINALIZE_ATTEMPTS = 3;
const FINALIZE_BACKOFF_MS = 250;
const ADVISORY_LOCK_KEY = 7_351_002; // unique to this job (Phase 10A uses 7_351_001)

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

// DATABASE-DRIVEN outbox sender for incomplete-checkout recovery e-mails. It follows the Phase 10A dispatcher rules
// exactly (and reuses its safeError / retry delays / token helpers), on its own table:
//  - the incomplete_checkout_emails table IS the queue (works with Redis down; one cheap pass a minute);
//  - a row is CLAIMED with FOR UPDATE SKIP LOCKED and every outcome write is conditional on the claim token;
//  - a message is re-queued ONLY when it is certain the provider did not accept it (checks failed, lease lost before
//    "begin send", or a provider error that proves non-acceptance). From "begin send" on, a row is never put back in the
//    queue: permanent error => FAILED (admin may retry), anything unexplained => FAILED + outcomeUnknown (no retry at all);
//  - an accepted send whose result cannot be saved is retried in memory and never re-sent.
// Everything is decided on LIVE data right before sending (decideSend): an order, expiry, renewed activity, consent,
// unsubscribe, cooldown and the attempt limit are all checked again for every single e-mail.
@Injectable()
export class IncompleteCheckoutDispatcher implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(IncompleteCheckoutDispatcher.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private stopped = false;
  private readonly unfinalized = new Map<string, () => Promise<number>>();
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms));
  sendLeaseMs = SEND_LEASE_MS;
  heartbeatMs = HEARTBEAT_MS;

  constructor(
    private readonly prisma: PrismaService,
    private readonly service: IncompleteCheckoutService,
    private readonly settings: IncompleteCheckoutSettingsService,
    private readonly consent: MarketingConsentService,
    private readonly messaging: MessagingService,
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
      return await this.features.allowsNewWork('incomplete_checkouts', 'incomplete_checkouts.dispatch');
    } catch {
      return true;
    }
  }

  onApplicationBootstrap() {
    if (process.env.NODE_ENV === 'test' || process.env.INCOMPLETE_CHECKOUT_SCHEDULER === 'off') return;
    this.timer = setTimeout(() => void this.loop(), FIRST_TICK_MS);
    this.timer.unref?.();
  }

  onApplicationShutdown() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  private async loop() {
    await this.tick();
    if (!this.stopped) {
      this.timer = setTimeout(() => void this.loop(), TICK_MS);
      this.timer.unref?.();
    }
  }

  /** One full pass. Safe to call concurrently / repeatedly: every step is idempotent. */
  async tick(now = new Date()): Promise<{ skipped?: string; maintained?: unknown; sent: number }> {
    if (this.running) return { skipped: 'overlap', sent: 0 };
    this.running = true;
    try {
      // maintain() ALWAYS runs: when recovery is disabled it only performs the data-minimisation scrub of finished guest
      // contact details (retention must not depend on a marketing feature flag)
      const maintained: unknown = await this.prisma.$transaction(
        async (tx) => {
          const r: Array<{ locked: boolean }> = await tx.$queryRaw(Prisma.sql`SELECT pg_try_advisory_xact_lock(${ADVISORY_LOCK_KEY}::bigint) AS locked`);
          if (!r[0]?.locked) return { skipped: 'locked' };
          return this.service.maintain(tx, now);
        },
        { timeout: 60_000, maxWait: 5_000 },
      );
      await this.retryUnfinalized();
      await this.recoverExpiredLeases(now);
      let sent = 0;
      for (let n = 0; n < MAX_SENDS_PER_TICK; n++) {
        if (!(await this.newWorkAllowed())) break;
        const ids = await this.claim(CLAIM_BATCH, new Date());
        if (ids.length === 0) break;
        for (const c of ids) if (await this.processOne(c.id, c.claimToken)) sent++;
      }
      return { maintained, sent };
    } catch (err) {
      this.logger.error(`incomplete-checkout pass failed: ${safeError(err)}`);
      return { skipped: 'error', sent: 0 };
    } finally {
      this.running = false;
    }
  }

  /** Atomically takes due PENDING rows (SKIP LOCKED: two workers never get the same row). */
  async claim(limit: number, now: Date): Promise<Array<{ id: string; claimToken: string }>> {
    const claimToken = randomBytes(12).toString('hex');
    const rows: Array<{ id: string }> = await this.prisma.$queryRaw(Prisma.sql`
      UPDATE "incomplete_checkout_emails" e
      SET "status" = 'SENDING', "claimToken" = ${claimToken}, "claimedAt" = ${now}, "attempts" = e."attempts" + 1, "updatedAt" = ${now},
          "leaseExpiresAt" = ${new Date(now.getTime() + CLAIM_LEASE_MS)}, "sendStartedAt" = NULL
      WHERE e."id" IN (
        SELECT "id" FROM "incomplete_checkout_emails"
        WHERE "status" = 'PENDING' AND "nextAttemptAt" <= ${now}
        ORDER BY "nextAttemptAt" ASC
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED)
      RETURNING e."id"`);
    return rows.map((r) => ({ id: r.id, claimToken }));
  }

  /** Dead-sender recovery by LEASE: before the provider call -> safe to queue again; after it -> FAILED + outcomeUnknown. */
  async recoverExpiredLeases(now: Date) {
    const parked = [...this.unfinalized.keys()];
    const notParked = parked.length ? { id: { notIn: parked } } : {};
    const safe = await this.prisma.incompleteCheckoutEmail.updateMany({
      where: { status: 'SENDING', sendStartedAt: null, leaseExpiresAt: { lt: now }, ...notParked },
      data: { status: 'PENDING', nextAttemptAt: now, claimToken: null, claimedAt: null, leaseExpiresAt: null, lastError: 'lease_expired_before_send' },
    });
    const unknownWhere = {
      status: 'SENDING' as const,
      OR: [
        { sendStartedAt: { not: null }, leaseExpiresAt: { lt: now } },
        { leaseExpiresAt: null, claimedAt: { lt: new Date(now.getTime() - LEGACY_STALE_MS) } },
      ],
      ...notParked,
    };
    const dead = await this.prisma.incompleteCheckoutEmail.findMany({ where: unknownWhere, select: { id: true, checkoutId: true }, take: 200 });
    if (dead.length) {
      await this.prisma.incompleteCheckoutEmail.updateMany({
        where: { ...unknownWhere, id: { in: dead.map((d: any) => d.id) } },
        data: { status: 'FAILED', outcomeUnknown: true, leaseExpiresAt: null, lastError: 'Interrupted while sending; outcome unknown. Not re-sent automatically.' },
      });
      await this.prisma.incompleteCheckout.updateMany({ where: { id: { in: dead.map((d: any) => d.checkoutId) }, status: 'ACTIVE' }, data: { nextEmailAt: null } });
    }
    return { requeued: safe.count, unknown: dead.length };
  }

  async retryUnfinalized() {
    for (const [id, write] of [...this.unfinalized]) {
      try {
        const count = await write();
        this.unfinalized.delete(id);
        if (count === 0) this.logger.warn(`recovery e-mail ${id}: result no longer applicable when saving (row was changed meanwhile)`);
      } catch (err) {
        this.logger.error(`recovery e-mail ${id}: still cannot save the result of an accepted send: ${safeError(err)}`);
      }
    }
  }

  private owned(id: string, claimToken: string) {
    return { id, claimToken, status: 'SENDING' as const };
  }

  /** Re-validates everything against live data, then sends exactly one e-mail. Returns true when it was sent. */
  async processOne(emailId: string, claimToken: string): Promise<boolean> {
    let providerCalled = false; // from here on the message MAY have been accepted: never re-queue
    try {
      const e: any = await this.prisma.incompleteCheckoutEmail.findUnique({
        where: { id: emailId },
        select: {
          id: true, sequence: true, trigger: true, attempts: true,
          checkout: {
            select: {
              id: true, attemptKey: true, status: true, customerId: true, contactEmail: true, contactPhone: true, startedAt: true, lastActivityAt: true,
              lastEmailAt: true, emailsSent: true, redeemedAt: true, recoveredFromId: true, itemsSnapshot: true,
              customer: { select: { name: true, email: true, phone: true, isActive: true, role: true } },
            },
          },
        },
      });
      if (!e) return false;
      const s = await this.settings.get();
      const r = e.checkout;
      const now = new Date();

      // LIVE facts, read right now
      const order = r.status === 'ACTIVE' ? await this.service.findCompletingOrder(this.prisma, r) : null;
      const live = (await this.service.revalidate(((r.itemsSnapshot as unknown as SnapshotLine[]) ?? []))).filter((l: any) => l.available);
      const email = normalizeEmail(r.customerId ? r.customer?.email : r.contactEmail);
      let consent: ConsentState = 'NONE';
      let suppressed = false;
      if (email) {
        const subs = await this.prisma.subscriber.findMany({
          where: { OR: [{ email: { equals: email, mode: 'insensitive' } }, { extraEmails: { has: email } }] },
          select: { consentStatus: true },
        });
        if (subs.some((x: any) => x.consentStatus === 'WITHDRAWN')) consent = 'WITHDRAWN';
        else if (subs.some((x: any) => x.consentStatus === 'OPTED_IN')) consent = 'OPTED_IN';
        suppressed = (await this.consent.suppressedSet('EMAIL', [email])).has(email);
      }
      // cooldown: the latest recovery e-mail already SENT to the same recipient (this attempt or an earlier one)
      const ownerFilter = r.customerId ? { customerId: r.customerId } : r.contactEmail ? { customerId: null, contactEmail: r.contactEmail } : null;
      const latest = ownerFilter
        ? await this.prisma.incompleteCheckoutEmail.findFirst({ where: { status: 'SENT', sentAt: { not: null }, id: { not: e.id }, checkout: ownerFilter as any }, orderBy: { sentAt: 'desc' }, select: { sentAt: true } })
        : null;
      const coolUntil = cooldownUntil(latest?.sentAt, now, s);
      const links = email ? this.consent.buildLinks('EMAIL', email) : null;
      const webBase = this.consent.webBaseUrl();

      const decision = decideSend({
        featureEnabled: s.enabled,
        status: r.status,
        trigger: e.trigger,
        emailsSent: r.emailsSent,
        maxEmails: s.maxEmails,
        orderPlaced: !!order,
        expired: isExpired(r.startedAt, now, s),
        stillInactive: isInactive(r.lastActivityAt, now, s),
        validLineCount: live.length,
        accountActive: r.customerId ? !!r.customer && r.customer.isActive === true && r.customer.role === 'CUSTOMER' : null,
        email,
        consent,
        suppressed,
        unsubscribeReady: !!links && !!webBase && this.messaging.isConfigured('EMAIL'),
        inCooldown: !!coolUntil,
      });

      switch (decision.action) {
        case 'complete':
          await this.cancel(e.id, claimToken, 'already_completed');
          if (order) await this.service.markCompleted(this.prisma, r, order, now);
          return false;
        case 'expire':
          await this.cancel(e.id, claimToken, 'expired');
          await this.prisma.incompleteCheckout.updateMany({ where: { id: r.id, status: 'ACTIVE' }, data: { status: 'EXPIRED', closedAt: now, closedReason: 'expired', nextEmailAt: null } });
          return false;
        case 'close':
          await this.cancel(e.id, claimToken, decision.reason);
          await this.prisma.incompleteCheckout.updateMany({ where: { id: r.id, status: 'ACTIVE' }, data: { status: 'CLOSED', closedAt: now, closedReason: decision.reason, nextEmailAt: null } });
          return false;
        case 'skip':
          await this.cancel(e.id, claimToken, decision.reason);
          await this.prisma.incompleteCheckout.updateMany({ where: { id: r.id, status: 'ACTIVE' }, data: { nextEmailAt: null } });
          return false;
        case 'defer': {
          // not now: release this slot (it does not count towards the limit) and plan the next one from live facts
          await this.cancel(e.id, claimToken, decision.reason);
          const next = decision.reason === 'cooldown' ? coolUntil : nextDueAfterActivity(r.lastActivityAt, r.lastEmailAt, r.emailsSent, s);
          await this.prisma.incompleteCheckout.updateMany({ where: { id: r.id, status: 'ACTIVE' }, data: { nextEmailAt: r.redeemedAt ? null : next } });
          return false;
        }
        case 'retry':
          await this.retryOrFail(e.id, claimToken, e.attempts, r.id, decision.reason);
          return false;
        default:
          break;
      }

      // ---- send. A fresh token per attempt; only its hash is stored (before sending, conditional on our claim).
      const token = generateRecoveryToken();
      const expires = new Date(Date.now() + s.tokenExpiryDays * 86_400_000);
      const stored = await this.prisma.incompleteCheckoutEmail.updateMany({
        where: this.owned(e.id, claimToken),
        data: { tokenHash: hashRecoveryToken(token), tokenExpiresAt: expires },
      });
      if (stored.count === 0) return false; // claim lost: never send without owning the row

      const html = this.buildHtml(r.customerId ? (r.customer?.name ?? '') : '', live.map((l: any) => ({ name: l.name, quantity: l.quantity })), `${webBase}/checkout/recover#t=${token}`);

      // BEGIN SEND: conditional on still owning the row AND a valid lease. After it succeeds the row is never re-queued.
      const beginAt = new Date();
      const begun = await this.prisma.incompleteCheckoutEmail.updateMany({
        where: { ...this.owned(e.id, claimToken), leaseExpiresAt: { gt: beginAt }, sendStartedAt: null },
        data: { sendStartedAt: beginAt, leaseExpiresAt: new Date(beginAt.getTime() + this.sendLeaseMs) },
      });
      if (begun.count === 0) return false;

      const stopHeartbeat = this.startHeartbeat(e.id, claimToken);
      let providerMessageId: string | null = null;
      try {
        providerCalled = true;
        const res = await this.messaging.send('EMAIL', email as string, 'Complete your order', html, {
          unsubscribe: { pageUrl: links!.pageUrl, oneClickUrl: links!.oneClickUrl, footerAddress: this.consent.footerAddress() },
        });
        providerMessageId = res.providerMessageId ?? null;
      } catch (err) {
        stopHeartbeat();
        await this.handleSendError(e.id, claimToken, e.attempts, r.id, err);
        return false;
      }
      stopHeartbeat();
      return await this.finalizeSent(e.id, e.sequence, claimToken, r.id, r.status, r.emailsSent, s, providerMessageId);
    } catch (err) {
      // never log the token, the address or the message body
      this.logger.error(`recovery e-mail ${emailId} failed unexpectedly: ${safeError(err)}`);
      try {
        if (providerCalled) {
          await this.prisma.incompleteCheckoutEmail.updateMany({
            where: this.owned(emailId, claimToken),
            data: { status: 'FAILED', outcomeUnknown: true, leaseExpiresAt: null, lastError: `Outcome unknown (not re-sent automatically): ${safeError(err)}` },
          });
        } else {
          await this.prisma.incompleteCheckoutEmail.updateMany({
            where: { ...this.owned(emailId, claimToken), sendStartedAt: null },
            data: { status: 'PENDING', nextAttemptAt: new Date(Date.now() + 10 * 60_000), lastError: 'internal_error', claimToken: null, leaseExpiresAt: null },
          });
        }
      } catch { /* the lease sweep covers this: it requeues only rows that never began sending */ }
      return false;
    }
  }

  private startHeartbeat(id: string, claimToken: string): () => void {
    const t = setInterval(() => {
      void this.prisma.incompleteCheckoutEmail
        .updateMany({ where: this.owned(id, claimToken), data: { leaseExpiresAt: new Date(Date.now() + this.sendLeaseMs) } })
        .catch(() => undefined);
    }, this.heartbeatMs);
    t.unref?.();
    return () => clearInterval(t);
  }

  /** Only errors that PROVE the message was not accepted are retried; everything unexplained is an unknown outcome. */
  private async handleSendError(id: string, claimToken: string, attempts: number, checkoutId: string, err: unknown) {
    if (err instanceof PermanentSendError) return this.fail(id, claimToken, checkoutId, safeError(err), false);
    if (err instanceof UnknownOutcomeError) return this.fail(id, claimToken, checkoutId, `Outcome unknown (not re-sent automatically): ${safeError(err)}`, true);
    if (err instanceof ProviderAuthError || err instanceof TemporarySendError) return this.retryOrFail(id, claimToken, attempts, checkoutId, safeError(err));
    return this.fail(id, claimToken, checkoutId, `Outcome unknown (unexpected error, not re-sent automatically): ${safeError(err)}`, true);
  }

  /** Saves "SENT" for a message the provider accepted (one transaction, retried, then parked). Never resets to PENDING. */
  private async finalizeSent(id: string, sequence: number, claimToken: string, checkoutId: string, checkoutStatus: string, sentBefore: number, s: any, providerMessageId: string | null): Promise<boolean> {
    const sentAt = new Date();
    const write = async () => {
      const count: number = await this.prisma.$transaction(async (tx: any) => {
        const done = await tx.incompleteCheckoutEmail.updateMany({
          where: { id, claimToken, OR: [{ status: 'SENDING' }, { status: 'FAILED', outcomeUnknown: true }] },
          data: { status: 'SENT', sentAt, providerMessageId, lastError: null, outcomeUnknown: false, claimToken: null, leaseExpiresAt: null },
        });
        if (done.count === 1) {
          await tx.incompleteCheckout.updateMany({
            where: { id: checkoutId },
            data: { emailsSent: { increment: 1 }, lastEmailAt: sentAt, nextEmailAt: checkoutStatus === 'ACTIVE' ? nextEmailAfterSend(sentAt, sentBefore + 1, s) : null },
          });
        }
        return done.count as number;
      });
      if (count === 1) await this.service.recordEvents(this.prisma, checkoutId, [{ type: 'email_sent', key: `email_sent:${sequence}` }]);
      return count;
    };
    for (let attempt = 1; attempt <= FINALIZE_ATTEMPTS; attempt++) {
      try {
        return (await write()) === 1;
      } catch (err) {
        this.logger.error(`recovery e-mail ${id}: saving the result failed (attempt ${attempt}/${FINALIZE_ATTEMPTS}): ${safeError(err)}`);
        if (attempt < FINALIZE_ATTEMPTS) await this.sleep(FINALIZE_BACKOFF_MS * attempt);
      }
    }
    this.unfinalized.set(id, write);
    this.logger.error(`recovery e-mail ${id} WAS accepted by the provider (message id ${providerMessageId ?? 'unavailable'}) but the result could not be saved yet; it will be saved later and is never re-sent`);
    return true;
  }

  private async cancel(id: string, claimToken: string, reason: string) {
    await this.prisma.incompleteCheckoutEmail.updateMany({ where: this.owned(id, claimToken), data: { status: 'CANCELLED', lastError: reason, claimToken: null, leaseExpiresAt: null } });
  }

  private async fail(id: string, claimToken: string, checkoutId: string, reason: string, unknown: boolean) {
    await this.prisma.incompleteCheckoutEmail.updateMany({
      where: this.owned(id, claimToken),
      data: unknown
        ? { status: 'FAILED', lastError: reason, outcomeUnknown: true, leaseExpiresAt: null }
        : { status: 'FAILED', lastError: reason, outcomeUnknown: false, claimToken: null, leaseExpiresAt: null },
    });
    // automatic sending for this attempt stops until an admin deliberately retries (or, for an unknown outcome, for good)
    await this.prisma.incompleteCheckout.updateMany({ where: { id: checkoutId, status: 'ACTIVE' }, data: { nextEmailAt: null } });
  }

  /** Only for failures that PROVE nothing was accepted (or that happened before sending). */
  private async retryOrFail(id: string, claimToken: string, attempts: number, checkoutId: string, reason: string) {
    const delay = retryDelayMs(attempts);
    if (delay === null) return this.fail(id, claimToken, checkoutId, `${reason} (gave up after ${attempts} attempts)`, false);
    await this.prisma.incompleteCheckoutEmail.updateMany({
      where: this.owned(id, claimToken),
      data: { status: 'PENDING', nextAttemptAt: new Date(Date.now() + delay), lastError: reason, claimToken: null, leaseExpiresAt: null, sendStartedAt: null },
    });
  }

  private buildHtml(name: string, lines: Array<{ name: string; quantity: number }>, link: string): string {
    const greeting = name.trim() ? `Hi ${escapeHtml(name.trim().split(/\s+/)[0])},` : 'Hi,';
    const list = lines.slice(0, 10).map((l) => `<li>${escapeHtml(l.name)} &times; ${l.quantity}</li>`).join('');
    const more = lines.length > 10 ? `<p>…and ${lines.length - 10} more item(s).</p>` : '';
    // deliberately no price, discount, stock or personal detail: all of it is re-checked when the customer returns
    return (
      `<p>${greeting}</p><p>You started checking out but did not finish. These items were in your order:</p><ul>${list}</ul>${more}` +
      `<p><a href="${escapeHtml(link)}">Return to checkout</a></p>` +
      `<p>Items, prices, delivery charges and availability are checked again when you return, so they may have changed.</p>`
    );
  }
}
