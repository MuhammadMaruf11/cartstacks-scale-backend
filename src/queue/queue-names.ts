// Names of the background-job queues. The same names are used by BullMQ (Redis) and by the PostgreSQL fallback queue.
export const QUEUE_NAMES = {
  EMAIL: 'email', // registered, no worker (the newsletter dispatcher is database-driven)
  // Own queue per domain: one Worker per @Processor and two workers on one queue name could swallow each other's jobs.
  ORDER_EMAIL: 'order-email',
  INVOICE: 'invoice',
  ANALYTICS_ROLLUP: 'analytics-rollup',
  CAMPAIGN_REMINDER: 'campaign-reminder',
} as const;
