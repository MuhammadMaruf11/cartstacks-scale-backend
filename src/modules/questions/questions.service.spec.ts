// Client Review Mini Phase 01 — Product Q&A: customer submission, validation, display filters and the
// FAQ-vs-customer distinction. The service is built by hand with in-memory fakes (no Nest testing module, no database).
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { QuestionsService } from './questions.service';

const PRODUCT_ID = '11111111-1111-4111-8111-111111111111';
const CATEGORY_ID = '22222222-2222-4222-8222-222222222222';

type Row = Record<string, any>;

function build(opts: { products?: string[]; categories?: string[]; rows?: Row[] } = {}) {
  const rows: Row[] = [...(opts.rows ?? [])];
  const products = opts.products ?? [PRODUCT_ID];
  const categories = opts.categories ?? [CATEGORY_ID];
  const log = { productWhere: [] as any[], created: [] as Row[], findManyWhere: [] as any[], dupWhere: [] as any[], cacheKeys: [] as string[], invalidated: 0, notified: [] as any[] };

  const prisma: any = {
    product: {
      findFirst: async ({ where }: any) => {
        log.productWhere.push(where);
        return products.includes(where.id) ? { id: where.id } : null;
      },
    },
    category: { findFirst: async ({ where }: any) => (categories.includes(where.id) ? { id: where.id } : null) },
    question: {
      findFirst: async ({ where }: any) => {
        log.dupWhere.push(where);
        return rows.find((r) => r.productId === where.productId && r.categoryId === where.categoryId && String(r.question).toLowerCase() === String(where.question.equals).toLowerCase() && r.source === where.source) ?? null;
      },
      create: async ({ data }: any) => {
        const row = { id: `q${rows.length + 1}`, answer: null, answeredAt: null, answeredById: null, ...data };
        rows.push(row);
        log.created.push(row);
        return row;
      },
      findMany: async (args: any) => {
        log.findManyWhere.push(args);
        return rows;
      },
      count: async () => rows.length,
      findUnique: async ({ where }: any) => rows.find((r) => r.id === where.id) ?? null,
      update: async ({ where, data }: any) => {
        const r = rows.find((x) => x.id === where.id)!;
        Object.assign(r, data);
        return r;
      },
    },
  };
  const redis: any = {
    getOrSet: async (key: string, _ttl: number, fn: () => Promise<unknown>) => {
      log.cacheKeys.push(key);
      return fn();
    },
    delByPattern: async () => {
      log.invalidated++;
    },
  };
  const notifications: any = { notifyBestEffort: async (n: any) => { log.notified.push(n); } };
  const service = new QuestionsService(prisma, redis, notifications);
  return { service, rows, log };
}

const ask = (over: Record<string, unknown> = {}) => ({ productId: PRODUCT_ID, question: 'Is this jacket waterproof?', name: 'Rahim K.', ...over }) as any;

describe('QuestionsService.ask (customer submission)', () => {
  it('stores a guest question as PENDING + CUSTOMER with no account link', async () => {
    const { service, log } = build();
    const res = await service.ask(ask());
    expect(res).toEqual({ submitted: true });
    expect(log.created).toHaveLength(1);
    const row = log.created[0];
    expect(row.status).toBe('PENDING');
    expect(row.source).toBe('CUSTOMER');
    expect(row.askerUserId).toBeNull();
    expect(row.askerEmail).toBeNull();
    expect(row.productId).toBe(PRODUCT_ID);
    expect(row.categoryId).toBeNull();
    expect(row.answer).toBeNull();
  });

  it('links a signed-in customer and falls back to the account e-mail (private)', async () => {
    const { service, log } = build();
    await service.ask(ask(), { id: 'user-1', email: 'rahim@example.com' });
    expect(log.created[0].askerUserId).toBe('user-1');
    expect(log.created[0].askerEmail).toBe('rahim@example.com');
  });

  it('prefers the e-mail typed in the form over the account e-mail', async () => {
    const { service, log } = build();
    await service.ask(ask({ email: 'other@example.com' }), { id: 'user-1', email: 'rahim@example.com' });
    expect(log.created[0].askerEmail).toBe('other@example.com');
  });

  it('never lets the request choose source, status or an answer', async () => {
    const { service, log } = build();
    await service.ask(ask({ source: 'ADMIN_FAQ', status: 'APPROVED', answer: 'Yes, totally.', askerUserId: 'someone-else', answeredById: 'admin' }));
    const row = log.created[0];
    expect(row.source).toBe('CUSTOMER');
    expect(row.status).toBe('PENDING');
    expect(row.answer).toBeNull();
    expect(row.askerUserId).toBeNull();
    expect(row.answeredById).toBeNull();
  });

  it('honeypot: pretends success and stores nothing', async () => {
    const { service, log } = build();
    expect(await service.ask(ask({ website: 'http://spam.example' }))).toEqual({ submitted: true });
    expect(log.created).toHaveLength(0);
    expect(log.notified).toHaveLength(0);
  });

  it('refuses a name that impersonates the shop', async () => {
    const { service, log } = build();
    await expect(service.ask(ask({ name: 'Bikubuy  Team' }))).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.ask(ask({ name: 'BIKUBUY' }))).rejects.toBeInstanceOf(BadRequestException);
    expect(log.created).toHaveLength(0);
  });

  it('refuses a question that is empty once zero-width characters are removed', async () => {
    const { service, log } = build();
    await expect(service.ask(ask({ question: '\u200B\u200B\u200B\u200B\u200B\u200B\u200B\u200B\u200B\u200B\u200B\u200B' }))).rejects.toBeInstanceOf(BadRequestException);
    expect(log.created).toHaveLength(0);
  });

  it('stores the CLEANED text', async () => {
    const { service, log } = build();
    await service.ask(ask({ question: 'Is  this\u0000 jacket\u200B waterproof?\r\n\r\n\r\n\r\nThanks', name: '  Rahim   K. ' }));
    expect(log.created[0].question).toBe('Is  this jacket waterproof?\n\nThanks');
    expect(log.created[0].askerName).toBe('Rahim K.');
  });

  it('needs exactly one target: both product and category is rejected', async () => {
    const { service } = build();
    await expect(service.ask(ask({ categoryId: CATEGORY_ID }))).rejects.toBeInstanceOf(BadRequestException);
  });

  it('only accepts a question about a PUBLIC product (active + published)', async () => {
    const { service, log } = build({ products: [] });
    await expect(service.ask(ask())).rejects.toBeInstanceOf(NotFoundException);
    expect(log.productWhere[0].isActive).toBe(true);
    expect(log.productWhere[0].isPublished).toBe(true);
  });

  it('treats the same question within 24 h as a duplicate: no second row, still "submitted"', async () => {
    const { service, log } = build();
    await service.ask(ask());
    const second = await service.ask(ask({ question: 'IS THIS JACKET WATERPROOF?' }));
    expect(second).toEqual({ submitted: true });
    expect(log.created).toHaveLength(1);
    expect(log.notified).toHaveLength(1);
  });

  it('does not treat an official FAQ with the same wording as a duplicate of a customer question', async () => {
    const faq = { id: 'f1', productId: PRODUCT_ID, categoryId: null, question: 'Is this jacket waterproof?', source: 'ADMIN_FAQ' };
    const { service, log } = build({ rows: [faq] });
    await service.ask(ask());
    expect(log.dupWhere[0].source).toBe('CUSTOMER');
    expect(log.created).toHaveLength(1);
  });

  it('notifies the team once, only for people allowed to see questions', async () => {
    const { service, log } = build();
    await service.ask(ask());
    expect(log.notified).toHaveLength(1);
    expect(log.notified[0].permission).toBe('questions.view');
    expect(log.notified[0].type).toBe('QUESTION');
  });
});

describe('QuestionsService.listPublic (display)', () => {
  it('shows only APPROVED + answered entries and never selects the asker e-mail or account', async () => {
    const { service, log } = build();
    await service.listPublic({ productId: PRODUCT_ID } as any);
    const args = log.findManyWhere[0];
    expect(args.where.status).toBe('APPROVED');
    expect(args.where.answer).toEqual({ not: null });
    expect(args.select.askerEmail).toBeUndefined();
    expect(args.select.askerUserId).toBeUndefined();
    expect(args.select.source).toBe(true);
  });

  it('filters by source and caches each source separately', async () => {
    const { service, log } = build();
    await service.listPublic({ productId: PRODUCT_ID, source: 'ADMIN_FAQ' } as any);
    await service.listPublic({ productId: PRODUCT_ID, source: 'CUSTOMER' } as any);
    await service.listPublic({ productId: PRODUCT_ID } as any);
    expect(log.findManyWhere[0].where.source).toBe('ADMIN_FAQ');
    expect(log.findManyWhere[1].where.source).toBe('CUSTOMER');
    expect(log.findManyWhere[2].where.source).toBeUndefined();
    expect(new Set(log.cacheKeys).size).toBe(3);
  });

  it('rejects a product and a category together', async () => {
    const { service } = build();
    await expect(service.listPublic({ productId: PRODUCT_ID, categoryId: CATEGORY_ID } as any)).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('QuestionsService admin actions keep the FAQ / customer distinction', () => {
  it('"Add FAQ" is ADMIN_FAQ, answered, attributed to the team, and clears the public cache', async () => {
    const { service, log } = build();
    const created = await service.create({ productId: PRODUCT_ID, question: 'How do I wash it?', answer: 'Cold wash.' } as any, 'admin-1');
    expect(created.source).toBe('ADMIN_FAQ');
    expect(created.askerName).toBe('CartStacks Scale Team');
    expect(created.status).toBe('APPROVED');
    expect(created.answeredById).toBe('admin-1');
    expect(log.invalidated).toBe(1);
  });

  it('answering a customer question publishes it but it stays a CUSTOMER question', async () => {
    const pending = { id: 'q9', productId: PRODUCT_ID, categoryId: null, question: 'Is it waterproof?', answer: null, status: 'PENDING', source: 'CUSTOMER', askerName: 'Rahim K.' };
    const { service, rows } = build({ rows: [pending] });
    await service.update('q9', { answer: 'Yes, it is.' } as any, 'admin-1');
    expect(rows[0].status).toBe('APPROVED');
    expect(rows[0].source).toBe('CUSTOMER');
  });

  it('cannot approve a question that has no answer', async () => {
    const pending = { id: 'q9', productId: PRODUCT_ID, categoryId: null, question: 'Is it waterproof?', answer: null, status: 'PENDING', source: 'CUSTOMER', askerName: 'Rahim K.' };
    const { service } = build({ rows: [pending] });
    await expect(service.update('q9', { status: 'APPROVED' } as any, 'admin-1')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('the admin list can be filtered by source', async () => {
    const { service, log } = build();
    await service.listAdmin({ source: 'CUSTOMER' } as any);
    expect(log.findManyWhere[0].where.source).toBe('CUSTOMER');
  });
});
