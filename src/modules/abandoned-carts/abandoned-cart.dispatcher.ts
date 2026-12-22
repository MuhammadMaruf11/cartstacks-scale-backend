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
import { AbandonedCartService } from './abandoned-cart.service';
import { AbandonedCartSettingsService } from './abandoned-cart.settings.service';
import { decideSend, nextEmailAfterSend, retryDelayMs, validLines, type ConsentState, type SnapshotLine } from './abandoned-cart.policy';
import { CART_ITEM_LINE_SELECT, toLineInput } from './abandoned-cart.lines';
import { generateRecoveryToken, hashRecoveryToken } from './abandoned-cart.token';
import { PlatformFeaturesService } from '../platform-features/platform-features.service';

const TICK_MS = 60_000; // one cheap pass a minute; no Redis, no tight polling
const FIRST_TICK_MS = 45_000;
// ONE row is claimed at a time: a claim's lease then only has to cover that row's own pre-send work, so a slow send can
// never make a row that is merely waiting its turn look dead.
const CLAIM_BATCH = 1;
const MAX_SENDS_PER_TICK = 50;
const CLAIM_LEASE_MS = 2 * 60_000; // claim -> "begin send": loading, checks, writing the token hash
const SEND_LEASE_MS = 3 * 60_000; // renewed every HEARTBEAT_MS while the provider call is in flight
const HEARTBEAT_MS = 30_000;
const LEGACY_STALE_MS = 15 * 60_000; // SENDING rows written before leases existed (no lease column value)
const FINALIZE_ATTEMPTS = 3;
const FINALIZE_BACKOFF_MS = 250;
const ADVISORY_LOCK_KEY = 7_351_001; // arbitrary, unique to this job

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** Short, secret-free text for the history column: no e-mail addresses, no URLs/tokens, bounded length. */
export function safeError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw
    .replace(/[^\s@<>"',;]+@[^\s@<>"',;]+/g, '[address]')
    .replace(/https?:\/\/\S+/g, '[url]')
    .replace(/\s+/g, ' ')
    .slice(0, 200);
}

// DATABASE-DRIVEN outbox sender (same approach as the newsletter dispatcher): the abandoned_cart_emails table IS the
// queue, so nothing depends on Redis. A row is CLAIMED with FOR UPDATE SKIP LOCKED, so two instances never take the same
// row; the unique (recoveryId, sequence) slot means an e-mail number exists once; every outcome write is conditional on
// the claim token.
//
// DUPLICATE-SEND SAFETY. A message is only ever re-queued while it is CERTAIN the provider did not accept it:
//   - before the provider is called (checks failed, lease lost, crash before "begin send"): sendStartedAt is still NULL;
//   - the provider said so (TemporarySendError / ProviderAuthError: not connected, rate limited, bad credentials).
// "Begin send" is one conditional UPDATE (owned row AND lease still valid) that stamps sendStartedAt. From that moment a
// row is NEVER put back in the queue: a permanent error becomes FAILED (retryable by an admin), anything else - timeout,
// crash, unexpected error, a lease that expired mid-send - becomes FAILED with outcomeUnknown=true, which has no retry
// path at all. A sender keeps its lease alive with a heartbeat for as long as the provider call is in flight, so a slow
// SMTP server is not mistaken for a dead sender. If the provider ACCEPTED the message but saving the result fails, the
// save is retried and then parked in memory and retried every tick; the row is never reset to PENDING.
@Injectable()
export class AbandonedCartDispatcher implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(AbandonedCartDispatcher.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false; // no overlapping passes inside one process
  private stopped = false;
  // sends the provider ACCEPTED whose result could not be saved yet: retried every tick, never re-sent
  private readonly unfinalized = new Map<string, () => Promise<number>>();
  /** overridable in tests */
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms));
  /** overridable in tests (production values are the constants above) */
  sendLeaseMs = SEND_LEASE_MS;
  heartbeatMs = HEARTBEAT_MS;

  constructor(
    private readonly prisma: PrismaService,
    private readonly service: AbandonedCartService,
    private readonly settings: AbandonedCartSettingsService,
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
      return await this.features.allowsNewWork('abandoned_carts', 'abandoned_carts.dispatch');
    } catch {
      return true;
    }
  }

  onApplicationBootstrap() {
    if (process.env.NODE_ENV === 'test' || process.env.ABANDONED_CART_SCHEDULER === 'off') return;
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
      const s = await this.settings.get();
      let maintained: unknown = null;
      if (s.enabled) {
        // cross-instance guard: only one instance maintains at a time; the others simply skip this minute
        maintained = await this.prisma.$transaction(
          async (tx) => {
            const r: Array<{ locked: boolean }> = await tx.$queryRaw(Prisma.sql`SELECT pg_try_advisory_xact_lock(${ADVISORY_LOCK_KEY}::bigint) AS locked`);
            if (!r[0]?.locked) return { skipped: 'locked' };
            return this.service.maintain(tx, now);
          },
          { timeout: 60_000, maxWait: 5_000 },
        );
      }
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
      this.logger.error(`abandoned-cart pass failed: ${safeError(err)}`);
      return { skipped: 'error', sent: 0 };
    } finally {
      this.running = false;
    }
  }

  /** Atomically takes due PENDING rows (SKIP LOCKED: two workers never get the same row). */
  async claim(limit: number, now: Date): Promise<Array<{ id: string; claimToken: string }>> {
    const claimToken = randomBytes(12).toString('hex');
    const rows: Array<{ id: string }> = await this.prisma.$queryRaw(Prisma.sql`
      UPDATE "abandoned_cart_emails" e
      SET "status" = 'SENDING', "claimToken" = ${claimToken}, "claimedAt" = ${now}, "attempts" = e."attempts" + 1, "updatedAt" = ${now},
          "leaseExpiresAt" = ${new Date(now.getTime() + CLAIM_LEASE_MS)}, "sendStartedAt" = NULL
      WHERE e."id" IN (
        SELECT "id" FROM "abandoned_cart_emails"
        WHERE "status" = 'PENDING' AND "nextAttemptAt" <= ${now}
        ORDER BY "nextAttemptAt" ASC
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED)
      RETURNING e."id"`);
    return rows.map((r) => ({ id: r.id, claimToken }));
  }

  /**
   * Dead-sender recovery, by LEASE (not by age): a row is only touched once its lease ran out, and a live sender renews it.
   *  - lease ran out BEFORE the provider was called  -> nothing was sent: safe to queue again;
   *  - lease ran out AFTER sendStartedAt (or a pre-lease row) -> the provider may have accepted it: FAILED + outcomeUnknown,
   *    never re-sent automatically and not retryable from the admin UI.
   * Rows whose accepted result is still being saved by this process are skipped.
   */
  async recoverExpiredLeases(now: Date) {
    const parked = [...this.unfinalized.keys()];
    const notParked = parked.length ? { id: { notIn: parked } } : {};
    const safe = await this.prisma.abandonedCartEmail.updateMany({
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
    const dead = await this.prisma.abandonedCartEmail.findMany({ where: unknownWhere, select: { id: true, recoveryId: true }, take: 200 });
    if (dead.length) {
      await this.prisma.abandonedCartEmail.updateMany({
        where: { ...unknownWhere, id: { in: dead.map((d: any) => d.id) } },
        // claimToken is KEPT: if the original sender is somehow still alive and reports success, it can resolve the row
        data: { status: 'FAILED', outcomeUnknown: true, leaseExpiresAt: null, lastError: 'Interrupted while sending; outcome unknown. Not re-sent automatically.' },
      });
      await this.prisma.abandonedCartRecovery.updateMany({ where: { id: { in: dead.map((d: any) => d.recoveryId) }, status: 'ABANDONED' }, data: { nextEmailAt: null } });
    }
    return { requeued: safe.count, unknown: dead.length };
  }

  /** Saves results of messages the provider already accepted. Success (or a changed row) removes them; failure keeps them parked. */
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
      const e: any = await this.prisma.abandonedCartEmail.findUnique({
        where: { id: emailId },
        select: {
          id: true, trigger: true, attempts: true,
          recovery: {
            select: {
              id: true, status: true, customerId: true, cartActivityAt: true, emailsSent: true, itemsSnapshot: true,
              customer: { select: { name: true, email: true, isActive: true, role: true } },
              cart: { select: { updatedAt: true, items: { select: CART_ITEM_LINE_SELECT } } },
            },
          },
        },
      });
      if (!e) return false;
      const s = await this.settings.get();
      const r = e.recovery;
      const lines = validLines((r.cart?.items ?? []).map(toLineInput));
      // converted = ANY order (even one cancelled later: the customer did place it) after the abandonment that contains a
      // product from this recovery's snapshot; a cancelled order must not make us e-mail the customer again
      const snapIds = [...new Set(((r.itemsSnapshot as unknown as SnapshotLine[]) ?? []).map((l) => l.productId))];
      const orderSince =
        r.customerId && snapIds.length
          ? (await this.prisma.order.count({
              where: { customerId: r.customerId, createdAt: { gt: r.cartActivityAt }, items: { some: { productId: { in: snapIds } } } },
            })) > 0
          : false;
      const email = normalizeEmail(r.customer?.email);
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
      const links = email ? this.consent.buildLinks('EMAIL', email) : null;
      const webBase = this.consent.webBaseUrl();

      const decision = decideSend({
        featureEnabled: s.enabled,
        recoveryStatus: r.status,
        trigger: e.trigger,
        emailsSent: r.emailsSent,
        maxEmails: s.maxEmails,
        cartUnchanged: !!r.cart && r.cart.updatedAt.getTime() === r.cartActivityAt.getTime(),
        orderSinceActivity: orderSince,
        validLineCount: lines.length,
        customerActive: !!r.customer && r.customer.isActive === true && r.customer.role === 'CUSTOMER',
        email,
        consent,
        suppressed,
        unsubscribeReady: !!links && !!webBase && this.messaging.isConfigured('EMAIL'),
      });

      if (decision.action === 'close') {
        await this.cancel(e.id, claimToken, decision.reason);
        await this.prisma.abandonedCartRecovery.updateMany({
          where: { id: r.id, status: 'ABANDONED' },
          data: { status: 'CLOSED', closedAt: new Date(), closedReason: decision.reason, nextEmailAt: null },
        });
        return false;
      }
      if (decision.action === 'skip') {
        await this.cancel(e.id, claimToken, decision.reason);
        await this.prisma.abandonedCartRecovery.updateMany({ where: { id: r.id, status: 'ABANDONED' }, data: { nextEmailAt: null } });
        return false;
      }
      if (decision.action === 'retry') {
        await this.retryOrFail(e.id, claimToken, e.attempts, r.id, decision.reason);
        return false;
      }

      // ---- send. A fresh token per attempt; only its hash is stored (before sending, conditional on our claim).
      const token = generateRecoveryToken();
      const expires = new Date(Date.now() + s.tokenExpiryDays * 86_400_000);
      const stored = await this.prisma.abandonedCartEmail.updateMany({
        where: this.owned(e.id, claimToken),
        data: { tokenHash: hashRecoveryToken(token), tokenExpiresAt: expires },
      });
      if (stored.count === 0) return false; // claim lost: never send without owning the row

      const html = this.buildHtml(r.customer?.name ?? '', lines.map((l) => ({ name: l.name, quantity: l.quantity })), `${webBase}/cart/recover#t=${token}`);

      // BEGIN SEND: one conditional write that only succeeds while we still own the row AND our lease is valid. If a
      // sweeper already took the row back, this fails and nothing is sent. After it succeeds the row can never be re-queued.
      const beginAt = new Date();
      const begun = await this.prisma.abandonedCartEmail.updateMany({
        where: { ...this.owned(e.id, claimToken), leaseExpiresAt: { gt: beginAt }, sendStartedAt: null },
        data: { sendStartedAt: beginAt, leaseExpiresAt: new Date(beginAt.getTime() + this.sendLeaseMs) },
      });
      if (begun.count === 0) return false;

      const stopHeartbeat = this.startHeartbeat(e.id, claimToken);
      let providerMessageId: string | null = null;
      try {
        providerCalled = true;
        const res = await this.messaging.send('EMAIL', email as string, 'You left something in your cart', html, {
          unsubscribe: { pageUrl: links!.pageUrl, oneClickUrl: links!.oneClickUrl, footerAddress: this.consent.footerAddress() },
        });
        providerMessageId = res.providerMessageId ?? null;
      } catch (err) {
        stopHeartbeat();
        await this.handleSendError(e.id, claimToken, e.attempts, r.id, err);
        return false;
      }
      stopHeartbeat();
      return await this.finalizeSent(e.id, claimToken, r.id, r.status, r.emailsSent, s, providerMessageId);
    } catch (err) {
      // never log the token, the address or the message body
      this.logger.error(`recovery e-mail ${emailId} failed unexpectedly: ${safeError(err)}`);
      try {
        if (providerCalled) {
          // The provider may have accepted it: NEVER queue it again. The row stays unresolved and is flagged unknown.
          await this.prisma.abandonedCartEmail.updateMany({
            where: this.owned(emailId, claimToken),
            data: { status: 'FAILED', outcomeUnknown: true, leaseExpiresAt: null, lastError: `Outcome unknown (not re-sent automatically): ${safeError(err)}` },
          });
        } else {
          // nothing was sent (sendStartedAt is still NULL): safe to try again later
          await this.prisma.abandonedCartEmail.updateMany({
            where: { ...this.owned(emailId, claimToken), sendStartedAt: null },
            data: { status: 'PENDING', nextAttemptAt: new Date(Date.now() + 10 * 60_000), lastError: 'internal_error', claimToken: null, leaseExpiresAt: null },
          });
        }
      } catch { /* the lease sweep covers this: it requeues only rows that never began sending */ }
      return false;
    }
  }

  /** Keeps the lease of an in-flight send alive so a slow provider call is never mistaken for a dead sender. */
  private startHeartbeat(id: string, claimToken: string): () => void {
    const t = setInterval(() => {
      void this.prisma.abandonedCartEmail
        .updateMany({ where: this.owned(id, claimToken), data: { leaseExpiresAt: new Date(Date.now() + this.sendLeaseMs) } })
        .catch(() => undefined);
    }, this.heartbeatMs);
    t.unref?.();
    return () => clearInterval(t);
  }

  /** Only errors that PROVE the message was not accepted are retried; everything unexplained is an unknown outcome. */
  private async handleSendError(id: string, claimToken: string, attempts: number, recoveryId: string, err: unknown) {
    if (err instanceof PermanentSendError) return this.fail(id, claimToken, recoveryId, safeError(err), false);
    if (err instanceof UnknownOutcomeError) return this.fail(id, claimToken, recoveryId, `Outcome unknown (not re-sent automatically): ${safeError(err)}`, true);
    if (err instanceof ProviderAuthError || err instanceof TemporarySendError) return this.retryOrFail(id, claimToken, attempts, recoveryId, safeError(err));
    return this.fail(id, claimToken, recoveryId, `Outcome unknown (unexpected error, not re-sent automatically): ${safeError(err)}`, true);
  }

  /**
   * Saves "SENT" for a message the provider accepted. The row and the recovery counters change in ONE transaction, and the
   * write is retried; if the database stays unavailable the write is parked and retried every tick. It never resets the
   * row to PENDING, so a persistence failure cannot cause a second e-mail. A row that a sweeper already flagged as
   * unknown (this sender was slow, not dead) is resolved to SENT by the same claim token.
   */
  private async finalizeSent(id: string, claimToken: string, recoveryId: string, recoveryStatus: string, emailsSentBefore: number, s: any, providerMessageId: string | null): Promise<boolean> {
    const sentAt = new Date();
    const write = () =>
      this.prisma.$transaction(async (tx: any) => {
        const done = await tx.abandonedCartEmail.updateMany({
          where: { id, claimToken, OR: [{ status: 'SENDING' }, { status: 'FAILED', outcomeUnknown: true }] },
          data: { status: 'SENT', sentAt, providerMessageId, lastError: null, outcomeUnknown: false, claimToken: null, leaseExpiresAt: null },
        });
        if (done.count === 1) {
          await tx.abandonedCartRecovery.updateMany({
            where: { id: recoveryId },
            data: { emailsSent: { increment: 1 }, lastEmailAt: sentAt, nextEmailAt: recoveryStatus === 'ABANDONED' ? nextEmailAfterSend(sentAt, emailsSentBefore + 1, s) : null },
          });
        }
        return done.count as number;
      });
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
    return true; // it was sent
  }

  private async cancel(id: string, claimToken: string, reason: string) {
    await this.prisma.abandonedCartEmail.updateMany({ where: this.owned(id, claimToken), data: { status: 'CANCELLED', lastError: reason, claimToken: null, leaseExpiresAt: null } });
  }

  /** `unknown` = the provider may have accepted it: kept un-retryable and the claim token is kept for late resolution. */
  private async fail(id: string, claimToken: string, recoveryId: string, reason: string, unknown: boolean) {
    await this.prisma.abandonedCartEmail.updateMany({
      where: this.owned(id, claimToken),
      data: unknown
        ? { status: 'FAILED', lastError: reason, outcomeUnknown: true, leaseExpiresAt: null }
        : { status: 'FAILED', lastError: reason, outcomeUnknown: false, claimToken: null, leaseExpiresAt: null },
    });
    // automatic sending for this cart stops until an admin deliberately retries (or, for an unknown outcome, for good)
    await this.prisma.abandonedCartRecovery.updateMany({ where: { id: recoveryId, status: 'ABANDONED' }, data: { nextEmailAt: null } });
  }

  /** Only for failures that PROVE nothing was accepted (or that happened before sending). */
  private async retryOrFail(id: string, claimToken: string, attempts: number, recoveryId: string, reason: string) {
    const delay = retryDelayMs(attempts);
    if (delay === null) return this.fail(id, claimToken, recoveryId, `${reason} (gave up after ${attempts} attempts)`, false);
    await this.prisma.abandonedCartEmail.updateMany({
      where: this.owned(id, claimToken),
      data: { status: 'PENDING', nextAttemptAt: new Date(Date.now() + delay), lastError: reason, claimToken: null, leaseExpiresAt: null, sendStartedAt: null },
    });
  }

  private buildHtml(name: string, lines: Array<{ name: string; quantity: number }>, link: string): string {
    const greeting = name.trim() ? `Hi ${escapeHtml(name.trim().split(/\s+/)[0])},` : 'Hi,';
    const list = lines.slice(0, 10).map((l) => `<li>${escapeHtml(l.name)} &times; ${l.quantity}</li>`).join('');
    const more = lines.length > 10 ? `<p>…and ${lines.length - 10} more item(s).</p>` : '';
    // deliberately no price, discount or stock statement: availability and prices are re-checked when the customer returns
    return (
      `<p>${greeting}</p><p>You left these items in your cart:</p><ul>${list}</ul>${more}` +
      `<p><a href="${escapeHtml(link)}">Return to your cart</a></p>` +
      `<p>Items, prices and availability are checked again when you return, so they may have changed.</p>`
    );
  }
}
