import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (relative) => readFileSync(new URL(relative, import.meta.url), 'utf8');

test('order placement persists only its transactional order-email outbox work; newsletter delivery is outside that call graph', () => {
  const orders = read('./orders.service.ts');
  const module = read('./orders.module.ts');
  const newsletter = read('../newsletter/newsletter.service.ts');
  const processor = read('./order-email.processor.ts');
  const createStart = orders.indexOf('async createWithMeta(');
  const createEnd = orders.indexOf('\n  async ', createStart + 10);
  const create = orders.slice(createStart, createEnd);
  assert.match(create, /jobs\.enqueue\(job\.queue, job\.name, job\.payload, \{ \.\.\.job\.options, tx \}\)/);
  assert.doesNotMatch(create, /NewsletterService|newsletter|MessagingService|EmailDeliveryService|\.send\(/i);
  assert.doesNotMatch(module, /NewsletterService|EmailDeliveryService/);
  assert.doesNotMatch(newsletter, /OrdersService|OrderEmailProcessor/);
  assert.match(processor, /emailService\.send\(/);
});
