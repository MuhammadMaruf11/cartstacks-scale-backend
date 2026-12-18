/* eslint-disable @typescript-eslint/no-explicit-any */
// In-memory stand-in for the subset of PrismaService used by the newsletter / consent code, for unit tests.
// It implements REAL semantics for the operators the code relies on (in, has, hasSome, contains, not, OR, AND,
// null, unique constraints, groupBy) so tests exercise business rules, not call counts.
// It does NOT model: SQL ($queryRaw is limited to the few statements listed below), transaction isolation or
// rollback, or row locking (SKIP LOCKED). Those need a real PostgreSQL (see scripts/newsletter/).
import { Prisma } from '@prisma/client';

type Row = Record<string, any>;

const same = (a: any, b: any) => (a instanceof Date && b instanceof Date ? +a === +b : Object.is(a, b));

function field(val: any, cond: any): boolean {
  if (cond === null) return val === null || val === undefined;
  if (cond instanceof Date || typeof cond !== 'object') return same(val, cond);
  return Object.entries(cond).every(([op, x]: [string, any]) => {
    switch (op) {
      case 'in': return (x as any[]).includes(val);
      case 'not': return !field(val, x);
      case 'has': return Array.isArray(val) && val.includes(x);
      case 'hasSome': return Array.isArray(val) && (x as any[]).some((i) => val.includes(i));
      case 'equals': return same(val, x);
      case 'contains':
        return typeof val === 'string' && (cond.mode === 'insensitive' ? val.toLowerCase().includes(String(x).toLowerCase()) : val.includes(x));
      case 'mode': return true;
      case 'lt': return val < x;
      case 'lte': return val <= x;
      case 'gt': return val > x;
      case 'gte': return val >= x;
      default: throw new Error(`fake-prisma: unsupported operator "${op}"`);
    }
  });
}

export function matches(row: Row, where: any): boolean {
  if (!where) return true;
  return Object.entries(where).every(([k, v]: [string, any]) => {
    if (k === 'AND') return (Array.isArray(v) ? v : [v]).every((w: any) => matches(row, w));
    if (k === 'OR') return (v as any[]).some((w) => matches(row, w)); // empty OR matches nothing, as in Prisma
    if (k === 'NOT') return !matches(row, v);
    if (k === 'channel_target') return row.channel === v.channel && row.target === v.target;
    return field(row[k], v);
  });
}

const uniqueError = () =>
  new (Prisma as any).PrismaClientKnownRequestError('Unique constraint failed', {
    code: 'P2002',
    clientVersion: 'test',
  });

class Table {
  rows: Row[] = [];
  private n = 0;
  constructor(private readonly name: string, private readonly uniques: string[][], private readonly defaults: () => Row, private readonly numericIds = false) {}

  private project(r: Row, select?: Record<string, boolean>): Row {
    if (!select) return r;
    return Object.fromEntries(Object.entries(select).filter(([, on]) => on).map(([k]) => [k, r[k]]));
  }
  private clone<T>(r: T): T {
    return r && typeof r === 'object' ? ({ ...(r as any), ...(Array.isArray((r as any).extraEmails) ? { extraEmails: [...(r as any).extraEmails] } : {}) } as T) : r;
  }
  private checkUnique(row: Row, ignoreId?: string) {
    for (const cols of this.uniques) {
      if (cols.some((c) => row[c] === null || row[c] === undefined)) continue;
      if (this.rows.some((r) => r.id !== ignoreId && cols.every((c) => r[c] === row[c]))) throw uniqueError();
    }
  }
  private insert(data: Row) {
    // numeric ids behave like a sequence shared by every writer of the table (raw-SQL fakes push rows too): max + 1
    const nextNumeric = () => this.rows.reduce((m, r) => (typeof r.id === 'bigint' && r.id > m ? r.id : m), 0n) + 1n;
    const row = { id: data.id ?? (this.numericIds ? nextNumeric() : `${this.name}-${++this.n}`), ...this.defaults(), ...data };
    this.checkUnique(row);
    this.rows.push(row);
    return row;
  }
  private apply(row: Row, data: Row) {
    for (const [k, v] of Object.entries(data)) {
      if (v === undefined) continue;
      if (v && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v) && 'increment' in v) row[k] += v.increment;
      else row[k] = v;
    }
  }
  private sorted(rows: Row[], orderBy: any) {
    const o = Array.isArray(orderBy) ? orderBy[0] : orderBy;
    if (!o) return rows;
    const [k, dir] = Object.entries(o)[0] as [string, string];
    return [...rows].sort((a, b) => (a[k] > b[k] ? 1 : a[k] < b[k] ? -1 : 0) * (dir === 'desc' ? -1 : 1));
  }

  async findMany(a: any = {}) {
    let r = this.sorted(this.rows.filter((x) => matches(x, a.where)), a.orderBy);
    if (a.skip) r = r.slice(a.skip);
    if (a.take !== undefined) r = r.slice(0, a.take);
    return r.map((x) => this.clone(this.project(x, a.select) as any));
  }
  async findFirst(a: any = {}) { return (await this.findMany({ ...a, take: 1 }))[0] ?? null; }
  async findUnique(a: any) {
    const r = this.rows.find((x) => matches(x, a.where));
    return r ? this.clone(this.project(r, a.select) as any) : null;
  }
  async count(a: any = {}) { return this.rows.filter((x) => matches(x, a.where)).length; }
  async create(a: any) { return this.clone(this.insert(a.data)); }
  async createMany(a: any) {
    let count = 0;
    for (const d of a.data) {
      try { this.insert(d); count++; } catch (e) { if (!a.skipDuplicates) throw e; }
    }
    return { count };
  }
  async update(a: any) {
    const r = this.rows.find((x) => matches(x, a.where));
    if (!r) throw new Error(`fake-prisma: ${this.name} not found`);
    const next = { ...r }; this.apply(next, a.data); this.checkUnique(next, r.id);
    this.apply(r, a.data);
    return this.clone(r);
  }
  async updateMany(a: any) {
    const hit = this.rows.filter((x) => matches(x, a.where));
    hit.forEach((r) => this.apply(r, a.data));
    return { count: hit.length };
  }
  async upsert(a: any) {
    const r = this.rows.find((x) => matches(x, a.where));
    if (r) { this.apply(r, a.update); return this.clone(r); }
    return this.clone(this.insert({ ...a.create }));
  }
  async delete(a: any) {
    const i = this.rows.findIndex((x) => matches(x, a.where));
    if (i < 0) throw new Error('not found');
    return this.rows.splice(i, 1)[0];
  }
  async groupBy(a: any) {
    const by: string[] = a.by;
    const groups = new Map<string, Row>();
    for (const r of this.rows.filter((x) => matches(x, a.where))) {
      const key = by.map((b) => r[b]).join('|');
      const g = groups.get(key) ?? { ...Object.fromEntries(by.map((b) => [b, r[b]])), _count: { _all: 0 } };
      g._count._all++;
      groups.set(key, g);
    }
    return [...groups.values()];
  }
}

export function createFakePrisma() {
  const now = () => new Date();
  const fake: any = {
    subscriber: new Table('sub', [['email'], ['phone']], () => ({
      name: null, email: null, extraEmails: [], phone: null, source: 'signup', createdAt: now(),
      consentStatus: 'NONE', consentAt: null, consentSource: null, consentNote: null, consentTextVersion: null,
      consentRecordedById: null, withdrawnAt: null, emailStatus: 'NONE', whatsappStatus: 'NONE', smsStatus: 'NONE',
    })),
    marketingSuppression: new Table('sup', [['channel', 'target']], () => ({
      reason: 'UNSUBSCRIBED', campaignId: null, createdAt: now(), updatedAt: now(), liftedAt: null, liftedById: null, liftNote: null,
    })),
    newsletterCampaign: new Table('camp', [['idempotencyKey']], () => ({
      subject: '', status: 'PROCESSING', sentCount: 0, failedCount: 0, totalRecipients: 0, createdAt: now(), completedAt: null, pausedAt: null,
    })),
    newsletterRecipient: new Table('rec', [['campaignId', 'target']], () => ({
      email: null, phone: null, name: null, subscriberId: null, status: 'PENDING', attempts: 0, nextAttemptAt: null,
      lockedAt: null, claimToken: null, handoffAt: null, failureReason: null, outcomeUnknown: false, sentAt: null, providerMessageId: null,
      sourceType: null, sources: null, manualRecipientId: null, updatedAt: now(),
    })),
    newsletterRecipientEvent: new Table('ev', [], () => ({ fromStatus: null, toStatus: null, attempt: null, reason: null, providerMessageId: null, actorId: null, sourceType: null, createdAt: new Date(Date.now() - 5000) }), true),
    newsletterManualRecipient: new Table('man', [['normalizedEmail']], () => ({
      name: null, notes: null, sourceLabel: null, consentStatus: 'NONE', consentAt: null, consentNote: null, consentRecordedById: null, withdrawnAt: null, createdById: null, createdAt: now(), updatedAt: now(),
    })),
    user: new Table('user', [['email']], () => ({ name: null, phone: null, role: 'CUSTOMER', isActive: true, createdAt: now() })),
    auditLog: new Table('audit', [], () => ({})),
    /** rows returned for the purchaser aggregation query */
    purchasers: [] as Array<{ phone: string; name: string; email: string | null }>,
    async $transaction(x: any) { return typeof x === 'function' ? x(fake) : Promise.all(x); },
    executed: [] as any[],
    /** every raw statement received, flattened (nested Prisma.sql fragments inlined) for assertions */
    rawLog: [] as Array<{ text: string; values: unknown[] }>,
    async $executeRaw(sql: any) { fake.executed.push(sql); return 0; },
    async $queryRaw(sql: any) {
      const sqlStrings = sql.s ?? sql.strings; // tolerate both property namings of a Prisma Sql object
      const sqlValues = sql.v ?? sql.values;
      const text: string = Array.isArray(sqlStrings) ? sqlStrings.join('?') : String(sqlStrings);
      fake.rawLog.push(flattenSql(sql));
      // ---- dispatcher statements (SIMULATED: these model the documented semantics of newsletter.claim-sql.ts; the SQL
      // itself is only verified by scripts/newsletter/verify-dispatcher-claim.mjs on a real PostgreSQL)
      const ev = (r: Row, type: string, from: string, to: string, reason?: string) =>
        fake.newsletterRecipientEvent.rows.push({ id: fake.newsletterRecipientEvent.rows.reduce((m: bigint, x: Row) => (x.id > m ? x.id : m), 0n) + 1n, campaignId: r.campaignId, recipientId: r.id, type, fromStatus: from, toStatus: to, attempt: r.attempts, reason: reason ?? null, providerMessageId: null, actorId: null, sourceType: r.sourceType ?? null, createdAt: new Date(Date.now() - 5000) });
      const owned = (ids: string[], tokens: string[]) =>
        fake.newsletterRecipient.rows.filter((r: Row) => {
          const i = ids.indexOf(r.id);
          return i >= 0 && r.claimToken !== null && r.claimToken === tokens[i] && r.status === 'SENDING';
        });
      if (text.includes('newsletter:gate')) {
        // ownership + pause gate + hand-off mark: rows with the caller's exact token whose campaign is not PAUSED
        const [ids, tokens] = flattenSql(sql).values as [string[], string[]];
        const hit = owned(ids, tokens).filter((r: Row) => fake.newsletterCampaign.rows.some((c: Row) => c.id === r.campaignId && c.status !== 'PAUSED'));
        hit.forEach((r: Row) => { r.lockedAt = new Date(); r.handoffAt = new Date(); ev(r, 'HANDED_OFF', 'SENDING', 'SENDING'); });
        return hit.map((r: Row) => ({ id: r.id }));
      }
      if (text.includes('newsletter:release')) {
        const [ids, tokens] = flattenSql(sql).values as [string[], string[]];
        const hit = owned(ids, tokens);
        hit.forEach((r: Row) => { r.status = 'PENDING'; r.lockedAt = null; r.claimToken = null; r.handoffAt = null; r.attempts = Math.max(r.attempts - 1, 0); ev(r, 'RELEASED', 'SENDING', 'PENDING'); });
        return hit.map((r: Row) => ({ id: r.id }));
      }
      if (text.includes('newsletter:stale-unknown') || text.includes('newsletter:stale-requeue')) {
        const minutes = flattenSql(sql).values[0] as number;
        const cutoff = Date.now() - minutes * 60_000;
        const stale = fake.newsletterRecipient.rows.filter((r: Row) => r.status === 'SENDING' && r.lockedAt && +r.lockedAt < cutoff);
        if (text.includes('newsletter:stale-unknown')) {
          const hit = stale.filter((r: Row) => r.handoffAt !== null || r.claimToken === null);
          hit.forEach((r: Row) => { r.status = 'FAILED'; r.outcomeUnknown = true; r.claimToken = null; ev(r, 'UNKNOWN_OUTCOME', 'SENDING', 'FAILED'); });
          return hit.map((r: Row) => ({ campaignId: r.campaignId }));
        }
        const hit = stale.filter((r: Row) => r.handoffAt === null && r.claimToken !== null);
        hit.forEach((r: Row) => { r.status = 'PENDING'; r.lockedAt = null; r.claimToken = null; r.attempts = Math.max(r.attempts - 1, 0); ev(r, 'REQUEUED', 'SENDING', 'PENDING'); });
        return hit.map((r: Row) => ({ campaignId: r.campaignId }));
      }
      if (text.includes('email AS k')) {
        const keys: string[] = sqlValues[0];
        return fake.subscriber.rows.filter((r: Row) => r.consentStatus === 'OPTED_IN' && r.email && keys.includes(r.email.toLowerCase())).map((r: Row) => ({ k: r.email.toLowerCase(), id: r.id }));
      }
      if (text.includes('phone AS k')) {
        const keys: string[] = sqlValues[0];
        return fake.subscriber.rows.filter((r: Row) => r.consentStatus === 'OPTED_IN' && r.phone && keys.includes(r.phone)).map((r: Row) => ({ k: r.phone, id: r.id }));
      }
      if (text.includes('array_agg')) return fake.purchasers;
      throw new Error(`fake-prisma: unsupported raw SQL: ${text.slice(0, 80)}`);
    },
  };
  return fake;
}

/** A Prisma `Sql` object (public properties `strings` / `values`; `s` / `v` tolerated for older builds). */
const isSql = (x: any) => !!x && typeof x === 'object' && (Array.isArray(x.strings) || Array.isArray(x.s));

/** Inlines nested Prisma.sql fragments: { text, values } in the order they would be sent. */
export function flattenSql(sql: any): { text: string; values: unknown[] } {
  const sqlStrings = sql?.strings ?? sql?.s;
  const sqlValues = sql?.values ?? sql?.v ?? [];
  const strings: string[] = Array.isArray(sqlStrings) ? sqlStrings : [String(sqlStrings ?? '')];
  let text = '';
  const values: unknown[] = [];
  strings.forEach((part, i) => {
    text += part;
    if (i < strings.length - 1) {
      const v = sqlValues[i];
      if (isSql(v)) {
        const inner = flattenSql(v);
        text += inner.text;
        values.push(...inner.values);
      } else if (Array.isArray(v) && v.some(isSql)) {
        v.forEach((x) => { const inner = flattenSql(x); text += inner.text + ' '; values.push(...inner.values); });
      } else {
        text += '?';
        values.push(v);
      }
    }
  });
  return { text, values };
}

export type FakePrisma = ReturnType<typeof createFakePrisma>;
