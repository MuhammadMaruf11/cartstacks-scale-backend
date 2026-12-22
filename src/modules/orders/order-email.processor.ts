/* eslint-disable @typescript-eslint/no-unsafe-assignment */
/* eslint-disable @typescript-eslint/no-unsafe-call */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { JobsService } from '../../jobs/jobs.service';
import { PermanentJobError, sanitizeJobError } from '../../jobs/job-errors';
import { PrismaService } from '../../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import { QUEUE_NAMES } from '../../queue/queue-names';
import { escapeHtml } from '../../common/utils/html-escape.util';

interface OrderEmailJobData {
  orderId: string;
  event:
    | 'order-placed'
    | 'status-shipped'
    | 'status-delivered'
    | 'status-cancelled'
    | 'status-failed-delivery'
    | 'status-returned';
}

// CUSTOMER ORDER EMAILS (see latest audit, item 10) — same
// Processor/WorkerHost pattern as NewsletterProcessor, but on its own
// dedicated queue (see queue.module.ts's comment on QUEUE_NAMES.ORDER_EMAIL
// for exactly why — two @Processor() classes cannot safely share one
// BullMQ queue). OrdersService enqueues a job (never sends inline — see
// its create()/updateStatus() for why), this processor fetches the order
// fresh and sends one plain HTML email per event. No template engine/
// component library introduced — these are small inline HTML strings,
// consistent with how NewsletterProcessor already does it, not a new email
// architecture.
@Injectable()
export class OrderEmailProcessor implements OnModuleInit {
  private readonly logger = new Logger(OrderEmailProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
    private readonly jobs: JobsService,
  ) {}

  // Registers this handler with the durable PostgreSQL job queue (retries/backoff/dead-letter live in JobsService).
  onModuleInit() {
    this.jobs.register(QUEUE_NAMES.ORDER_EMAIL, async (job) => {
      await this.process(job);
    });
  }

  /**
   * Handles one order-email job. Delivery states are kept distinct (and logged as such):
   *   queued    -> the outbox row / BullMQ job exists (written in the checkout transaction, nothing sent yet)
   *   processed -> this handler ran to completion
   *   sent      -> the SMTP server ACCEPTED the message (only this outcome is logged as "sent")
   * Any failure to send THROWS so the queue (BullMQ or PostgreSQL) retries with backoff; the job is only recorded as
   * completed after a send was accepted, or after a deliberate, logged skip (no recipient / order gone).
   */
  async process(job: {
    name: string;
    payload: unknown;
    attempt?: number;
  }): Promise<
    'sent' | 'skipped-no-recipient' | 'skipped-order-missing' | 'ignored'
  > {
    if (job.name !== 'order-email') return 'ignored';

    // V1.1.0 Task 05: a payload without orderId / event can never succeed (it used to reach Prisma as `where: { id: undefined }`
    // and be retried 6 times): fail permanently with a clear reason instead of burning the whole retry budget.
    const raw = job.payload as Partial<OrderEmailJobData> | null | undefined;
    if (
      !raw ||
      typeof raw.orderId !== 'string' ||
      raw.orderId.length === 0 ||
      typeof raw.event !== 'string' ||
      raw.event.length === 0
    ) {
      throw new PermanentJobError(
        'order-email job has an invalid payload (orderId and event are required)',
      );
    }
    const { orderId, event } = raw as OrderEmailJobData;

    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { items: true },
    });
    if (!order) {
      this.logger.warn(
        `order-email SKIPPED (order not found): order=${orderId} event=${event}`,
      );
      return 'skipped-order-missing';
    }
    if (!order.customerEmail) {
      // Guest orders don't always have an email — nothing to send to, not an error. Logged so it is never mistaken
      // for a delivered message.
      this.logger.log(
        `order-email SKIPPED (no customer e-mail on the order): order=${order.orderNumber} event=${event}`,
      );
      return 'skipped-no-recipient';
    }

    const content = this.buildEmailContent(event, order);
    if (!content) return 'ignored';

    try {
      const res = await this.emailService.send({
        to: order.customerEmail,
        subject: content.subject,
        html: content.html,
      });
      this.logger.log(
        `order-email SENT (accepted by SMTP): order=${order.orderNumber} event=${event} messageId=${res?.messageId ?? 'n/a'} attempt=${job.attempt ?? 1}`,
      );
      return 'sent';
    } catch (err) {
      // Re-thrown on purpose: the queue retries with backoff; never swallowed into a fake success.
      this.logger.warn(
        `order-email send FAILED (will be retried by the queue): order=${order.orderNumber} event=${event} attempt=${job.attempt ?? 1}: ${sanitizeJobError(err)}`,
      );
      throw err;
    }
  }

  private buildEmailContent(
    event: OrderEmailJobData['event'],
    order: any,
  ): { subject: string; html: string } | null {
    // EMAIL HTML SAFETY (FINAL V1 POLISH PASS, section 11) — every value
    // below originates from customer input or admin-entered product data
    // (productNameSnapshot, customerName, orderNumber) rather than a fixed
    // string this code wrote itself, so it is escaped before being placed
    // inside the HTML template. quantity/lineTotal/total are numeric
    // (Decimal/number), not free text, but are still run through the same
    // escaper for consistency and defense-in-depth.
    const itemsHtml = order.items
      .map(
        (item: any) =>
          `<tr><td style="padding:4px 8px;">${escapeHtml(item.productNameSnapshot)}</td><td style="padding:4px 8px;">×${escapeHtml(item.quantity)}</td><td style="padding:4px 8px;">৳${escapeHtml(item.lineTotal)}</td></tr>`,
      )
      .join('');
    const itemsTable = `<table style="width:100%;border-collapse:collapse;margin:12px 0;">${itemsHtml}</table>`;
    const greeting = `<p>Hi ${escapeHtml(order.customerName)},</p>`;
    const footer = `<p style="color:#666;font-size:13px;margin-top:24px;">Order #${escapeHtml(order.orderNumber)}</p>`;

    switch (event) {
      case 'order-placed':
        return {
          subject: `Order Confirmed — #${order.orderNumber}`,
          html: `${greeting}<p>Thanks for your order! We've received it and it's being processed.</p>${itemsTable}<p><strong>Total: ৳${escapeHtml(order.total)}</strong></p>${footer}`,
        };
      case 'status-shipped':
        return {
          subject: `Your order has shipped — #${order.orderNumber}`,
          html: `${greeting}<p>Your order is on its way.</p>${itemsTable}${footer}`,
        };
      case 'status-delivered':
        return {
          subject: `Your order was delivered — #${order.orderNumber}`,
          html: `${greeting}<p>Your order has been delivered. We hope you enjoy it!</p>${itemsTable}${footer}`,
        };
      case 'status-cancelled':
        return {
          subject: `Your order was cancelled — #${order.orderNumber}`,
          html: `${greeting}<p>Your order has been cancelled. If you didn't request this, please contact support.</p>${footer}`,
        };
      case 'status-failed-delivery':
        return {
          subject: `Delivery attempt failed — #${order.orderNumber}`,
          html: `${greeting}<p>We attempted to deliver your order but it could not be completed. Please contact support to arrange redelivery.</p>${footer}`,
        };
      case 'status-returned':
        return {
          subject: `Your return has been processed — #${order.orderNumber}`,
          html: `${greeting}<p>Your returned order has been received and processed on our end.</p>${footer}`,
        };
      default:
        return null;
    }
  }
}
