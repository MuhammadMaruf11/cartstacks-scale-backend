/* eslint-disable @typescript-eslint/no-redundant-type-constituents */
import { QUEUE_NAMES } from '../queue/queue-names';

/**
 * Order e-mail job contract shared by every producer (checkout outbox, status changes) and the worker.
 *
 * RETRY POLICY: 6 attempts, exponential backoff from 30 s (30 s, 1 m, 2 m, 4 m, 8 m ~ 15 minutes of retrying). The previous
 * 3 x 5 s policy gave up after ~15 SECONDS, far too short to ride out a normal SMTP/DNS/provider hiccup. Identical in
 * BullMQ (per-job options) and the PostgreSQL queue (JobsService.fail()).
 */
export const ORDER_EMAIL_RETRY = { maxAttempts: 6, backoffMs: 30_000 } as const;

export type OrderEmailEvent =
  | 'order-placed'
  | 'status-shipped'
  | 'status-delivered'
  | 'status-cancelled'
  | 'status-failed-delivery'
  | 'status-returned';

/** One logical e-mail per (order, event): a second enqueue while one is pending/running is a no-op. */
export const orderEmailDedupeKey = (
  orderId: string,
  event: OrderEmailEvent | string,
) => `order-email:${orderId}:${event}`;

export const orderEmailJob = (
  orderId: string,
  event: OrderEmailEvent | string,
) => ({
  queue: QUEUE_NAMES.ORDER_EMAIL,
  name: 'order-email' as const,
  payload: { orderId, event },
  options: {
    dedupeKey: orderEmailDedupeKey(orderId, event),
    ...ORDER_EMAIL_RETRY,
  },
});
