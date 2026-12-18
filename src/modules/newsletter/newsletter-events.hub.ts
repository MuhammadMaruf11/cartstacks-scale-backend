/* eslint-disable @typescript-eslint/no-explicit-any */
import { Injectable, Logger, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { Observable, Subscriber } from 'rxjs';
import { PrismaService } from '../../prisma/prisma.service';
import { NewsletterService } from './newsletter.service';
import { displayStatusAfterEvent } from './recipient-status';

export interface SseMessage {
  id?: string;
  type?: string;
  data: unknown;
}

// DURABLE-FIRST SSE. The source of truth is newsletter_recipient_events (append-only, BIGINT cursor). A hub instance
// only fans events out; it holds no state that matters: any instance can serve any reconnect from the database, so
// multiple backend instances work without coordination and nothing is lost when a connection or an instance dies.
//  - ONE poller per campaign per instance (not per client, not per event): a single indexed range query per tick.
//  - LAG_MS keeps the reader slightly behind "now" so a transaction that committed slightly out of id order is not
//    skipped by the cursor (events are inserted in short single-statement transactions).
//  - Counters are recomputed once per tick that delivered events (2 indexed queries), never per event.
//  - Nothing here is awaited by the dispatcher: an SSE failure cannot slow or stop sending.
// PostgreSQL LISTEN/NOTIFY is deliberately NOT used: it needs a dedicated connection per instance and is lossy;
// the 1s indexed poll bounded to campaigns that have an open viewer is simpler and equally durable.
//
// ORDERING (reviewed in the "final gap closure"). Event ids come from ONE BIGSERIAL shared by all campaigns and are
// allocated at INSERT time, but become visible at COMMIT time, so a transaction that allocated id 100 can commit AFTER
// one that allocated id 101. A reader that only advances a high-water cursor would then skip 100 for good. Defence in
// depth (no PostgreSQL feature beyond plain indexed reads, no per-client queries):
//  1. LAG_MS keeps the head reader slightly behind "now" (covers the normal short single-statement transactions);
//  2. a LATE-ARRIVAL SWEEP, once per SWEEP_MS per room, re-reads the id range (oldest tracked id .. cursor] and
//     delivers every event that is not in the room's `recent` set. A late commit is therefore delivered within one sweep
//     (out of id order, which clients handle: per-recipient ordering by event id, duplicates ignored by id);
//  3. the stream is NEVER the source of truth: every (re)connect is followed by an authoritative REST reload on the
//     client, and a per-room `counters` frame (recomputed from the recipient rows) is sent at least every COUNTERS_MS,
//     so counters reconcile with the durable rows even if a frame was lost.
// Residual assumption (cannot be removed without schema changes): an event-writing transaction commits within
// SWEEP_WINDOW_MS of its insert. Event writes are single statements or short interactive transactions (Prisma's
// default interactive timeout is 5 s), far below the window.
export const hubTuning = {
  POLL_MS: 1000,
  LAG_MS: 1000,
  SWEEP_MS: 4000,
  SWEEP_WINDOW_MS: 60_000, // how long delivered ids stay tracked (must exceed the longest event-writing transaction)
  COUNTERS_MS: 10_000,
};
const PAGE = 500;
const REPLAY_PAGES = 4; // up to 2000 missed events are replayed; more => `resync`
const HEARTBEAT_MS = 15_000;
const SEEN_MAX = 20_000;
const SWEEP_TAKE = 2000;
const MAX_CLIENTS_PER_CAMPAIGN = 50;
const MAX_CLIENTS_TOTAL = 300;
const MAX_QUEUE = 5000;

interface Client {
  sub: Subscriber<SseMessage>;
  lastId: bigint; // highest id delivered (informational: replay start)
  seen: Set<bigint>; // ids already sent on this connection: duplicates and late arrivals are told apart by id, not by order
  ready: boolean;
  queue: any[];
  heartbeat?: NodeJS.Timeout;
}
interface Room {
  cursor: bigint;
  clients: Set<Client>;
  timer?: NodeJS.Timeout;
  busy: boolean;
  recent: Map<bigint, number>; // ids read by this room -> createdAt (ms), for the late-arrival sweep
  lastSweep: number;
  lastCounters: number;
}

@Injectable()
export class NewsletterEventsHub implements OnModuleDestroy {
  static tuning = hubTuning;
  private readonly logger = new Logger(NewsletterEventsHub.name);
  private readonly rooms = new Map<string, Room>();
  private total = 0;
  private closed = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly service: NewsletterService,
  ) {}

  onModuleDestroy() {
    this.closed = true;
    for (const [id, room] of this.rooms) {
      if (room.timer) clearTimeout(room.timer);
      for (const c of room.clients) {
        if (c.heartbeat) clearInterval(c.heartbeat);
        c.sub.complete();
      }
      this.rooms.delete(id);
    }
    this.total = 0;
  }

  /** for tests / diagnostics */
  stats() {
    return { rooms: this.rooms.size, clients: this.total };
  }

  private lagCutoff() {
    return new Date(Date.now() - NewsletterEventsHub.tuning.LAG_MS);
  }

  private async head(campaignId: string): Promise<bigint> {
    const r = await this.prisma.newsletterRecipientEvent.findFirst({
      where: { campaignId, createdAt: { lte: this.lagCutoff() } },
      orderBy: { id: 'desc' },
      select: { id: true },
    });
    return r ? BigInt(r.id as any) : 0n;
  }

  static parseCursor(v?: string | null): bigint | null {
    if (v === undefined || v === null || v === '') return null;
    return /^\d{1,18}$/.test(v) ? BigInt(v) : null;
  }

  private toMessage(e: any): SseMessage {
    return {
      id: String(e.id),
      type: 'recipient',
      data: {
        id: String(e.id),
        recipientId: e.recipientId,
        event: e.type,
        fromStatus: e.fromStatus ?? null,
        toStatus: e.toStatus ?? null,
        displayStatus: displayStatusAfterEvent(e),
        attempt: e.attempt ?? null,
        reason: e.reason ?? null,
        providerMessageId: e.providerMessageId ?? null,
        sourceType: e.sourceType ?? null,
        at: e.createdAt instanceof Date ? e.createdAt.toISOString() : e.createdAt,
      },
    };
  }

  /** Authorization (permission + campaign existence) is done by the caller BEFORE subscribe. */
  subscribe(campaignId: string, lastEventId?: string | null): Observable<SseMessage> {
    if (this.closed || this.total >= MAX_CLIENTS_TOTAL) throw new ServiceUnavailableException('Too many live monitors; try again shortly');
    const existing = this.rooms.get(campaignId);
    if (existing && existing.clients.size >= MAX_CLIENTS_PER_CAMPAIGN) throw new ServiceUnavailableException('Too many live monitors for this campaign');
    return new Observable<SseMessage>((sub) => {
      const client: Client = { sub, lastId: 0n, seen: new Set(), ready: false, queue: [] };
      let room: Room | undefined;
      let gone = false;
      void (async () => {
        try {
          const head = await this.head(campaignId);
          room = this.rooms.get(campaignId);
          if (!room) {
            room = { cursor: head, clients: new Set(), busy: false, recent: await this.seedRecent(campaignId, head), lastSweep: Date.now(), lastCounters: Date.now() };
            // another subscriber may have created the room while we awaited: use theirs
            const raced = this.rooms.get(campaignId);
            if (raced) room = raced;
            else this.rooms.set(campaignId, room);
          }
          room.clients.add(client);
          this.total++;
          client.heartbeat = setInterval(() => sub.next({ type: 'heartbeat', data: { t: Date.now() } }), HEARTBEAT_MS);
          client.heartbeat.unref?.();
          if (gone) return this.leave(campaignId, client);
          const from = DEFAULTS.parse(lastEventId);
          client.lastId = from ?? head;
          const counters = await this.service.countersFor(campaignId);
          const campaign = await this.service.findOne(campaignId);
          sub.next({ type: 'hello', data: { campaignId, cursor: String(client.lastId), campaignStatus: campaign.status, counters, replaying: from !== null } });
          if (from !== null) await this.replay(campaignId, client, from, head);
          // flush what the poller delivered while we were replaying (the queue holds only ids > the replay end)
          client.ready = true;
          const q = client.queue.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
          client.queue = [];
          for (const e of q) this.deliver(client, e);
          this.schedule(campaignId, room, 0);
        } catch (err) {
          this.logger.warn(`SSE subscribe failed for campaign ${campaignId}: ${err instanceof Error ? err.message : err}`);
          sub.error(err);
        }
      })();
      return () => {
        gone = true;
        this.leave(campaignId, client);
      };
    });
  }

  private leave(campaignId: string, client: Client) {
    if (client.heartbeat) clearInterval(client.heartbeat);
    const room = this.rooms.get(campaignId);
    if (!room || !room.clients.delete(client)) return;
    this.total = Math.max(0, this.total - 1);
    if (room.clients.size === 0) {
      if (room.timer) clearTimeout(room.timer);
      this.rooms.delete(campaignId); // no viewer => no polling, no memory
    }
  }

  private deliver(client: Client, e: any) {
    const id = BigInt(e.id);
    // duplicate (replay + poller overlap, sweep re-read) -> ignored. A LOWER id that was never sent (a late commit) is
    // delivered: ordering is by id per recipient on the client, not by arrival.
    if (client.seen.has(id)) return;
    client.seen.add(id);
    if (client.seen.size > SEEN_MAX) {
      const keep = [...client.seen].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).slice(-SEEN_MAX / 2);
      client.seen = new Set(keep);
    }
    if (id > client.lastId) client.lastId = id;
    client.sub.next(this.toMessage(e));
  }

  private async replay(campaignId: string, client: Client, from: bigint, head: bigint) {
    let cursor = from;
    for (let page = 0; page < REPLAY_PAGES; page++) {
      const rows = await this.prisma.newsletterRecipientEvent.findMany({
        where: { campaignId, id: { gt: cursor, lte: head }, createdAt: { lte: this.lagCutoff() } },
        orderBy: { id: 'asc' },
        take: PAGE,
      });
      for (const e of rows) this.deliver(client, e);
      if (rows.length < PAGE) return;
      cursor = BigInt(rows[rows.length - 1].id as any);
    }
    // too far behind: the client must reload the authoritative state; it then continues from the current head
    client.lastId = head;
    client.sub.next({ type: 'resync', data: { cursor: String(head) } });
  }

  /** Events of this campaign inside the tracking window that are already visible: the sweep must not treat them as late. */
  private async seedRecent(campaignId: string, head: bigint): Promise<Map<bigint, number>> {
    const rows = await this.prisma.newsletterRecipientEvent.findMany({
      where: { campaignId, id: { lte: head }, createdAt: { gt: new Date(Date.now() - NewsletterEventsHub.tuning.SWEEP_WINDOW_MS) } },
      orderBy: { id: 'asc' },
      take: 5000,
      select: { id: true, createdAt: true },
    });
    return new Map(rows.map((r: any) => [BigInt(r.id), +new Date(r.createdAt)] as [bigint, number]));
  }

  private track(room: Room, e: any) {
    room.recent.set(BigInt(e.id), +new Date(e.createdAt));
  }

  /** Drops tracked ids that are older than the window; monotone by id so the sweep floor (oldest tracked id) stays correct. */
  private prune(room: Room) {
    const cutoff = Date.now() - NewsletterEventsHub.tuning.SWEEP_WINDOW_MS;
    let pruneId: bigint | null = null;
    for (const [id, at] of room.recent) if (at < cutoff && (pruneId === null || id > pruneId)) pruneId = id;
    if (pruneId === null) return;
    for (const id of room.recent.keys()) if (id <= pruneId) room.recent.delete(id);
  }

  /**
   * Late-arrival sweep: events in (oldest tracked id, cursor] that were never read by this room were committed after
   * a higher id (out-of-order commit). Delivers them now. One indexed range query per room per SWEEP_MS.
   */
  private async sweep(campaignId: string, room: Room): Promise<boolean> {
    if (room.recent.size === 0) return false;
    let floor: bigint | null = null;
    for (const id of room.recent.keys()) if (floor === null || id < floor) floor = id;
    const rows = await this.prisma.newsletterRecipientEvent.findMany({
      where: { campaignId, id: { gt: floor as bigint, lte: room.cursor } },
      orderBy: { id: 'asc' },
      take: SWEEP_TAKE,
    });
    const late = rows.filter((r: any) => !room.recent.has(BigInt(r.id)));
    if (late.length === 0) return false;
    for (const e of late) this.track(room, e);
    this.fanOut(room, late);
    this.logger.warn(`SSE campaign ${campaignId}: ${late.length} late-committed event(s) delivered by the sweep`);
    return true;
  }

  private fanOut(room: Room, rows: any[]) {
    for (const c of room.clients) {
      if (!c.ready) {
        c.queue.push(...rows);
        if (c.queue.length > MAX_QUEUE) { c.queue = []; c.sub.next({ type: 'resync', data: { cursor: String(room.cursor) } }); c.lastId = room.cursor; }
        continue;
      }
      for (const e of rows) this.deliver(c, e);
    }
  }

  private schedule(campaignId: string, room: Room, delay = NewsletterEventsHub.tuning.POLL_MS) {
    if (this.closed || room.timer || room.clients.size === 0) return;
    room.timer = setTimeout(() => {
      room.timer = undefined;
      void this.poll(campaignId, room);
    }, delay);
    room.timer.unref?.();
  }

  private async poll(campaignId: string, room: Room) {
    if (room.busy || this.closed || this.rooms.get(campaignId) !== room) return;
    room.busy = true;
    let more = false;
    try {
      let delivered = false;
      const rows = await this.prisma.newsletterRecipientEvent.findMany({
        where: { campaignId, id: { gt: room.cursor }, createdAt: { lte: this.lagCutoff() } },
        orderBy: { id: 'asc' },
        take: PAGE,
      });
      if (rows.length) {
        room.cursor = BigInt(rows[rows.length - 1].id as any);
        more = rows.length === PAGE;
        for (const e of rows) this.track(room, e);
        this.fanOut(room, rows);
        delivered = true;
      }
      const t = NewsletterEventsHub.tuning;
      if (Date.now() - room.lastSweep >= t.SWEEP_MS) {
        room.lastSweep = Date.now();
        if (await this.sweep(campaignId, room)) delivered = true;
        this.prune(room);
      }
      // counters are recomputed from the recipient rows once per tick that delivered something, and at least every
      // COUNTERS_MS even when idle (a pause/resume by another admin, or a lost frame, reconciles within seconds). Never per client.
      if (delivered || Date.now() - room.lastCounters >= t.COUNTERS_MS) {
        room.lastCounters = Date.now();
        const [counters, campaign] = await Promise.all([this.service.countersFor(campaignId), this.service.findOne(campaignId).catch(() => null)]);
        for (const c of room.clients) if (c.ready) c.sub.next({ type: 'counters', data: { campaignStatus: campaign?.status ?? null, counters } });
      }
    } catch (err) {
      // never propagates: SSE problems must not affect anything else
      this.logger.warn(`SSE poll failed for campaign ${campaignId}: ${err instanceof Error ? err.message : err}`);
    } finally {
      room.busy = false;
      this.schedule(campaignId, room, more ? 0 : NewsletterEventsHub.tuning.POLL_MS);
    }
  }
}

const DEFAULTS = { parse: NewsletterEventsHub.parseCursor };
