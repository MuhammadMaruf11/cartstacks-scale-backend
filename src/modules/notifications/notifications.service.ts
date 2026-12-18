/* eslint-disable @typescript-eslint/no-unnecessary-type-assertion */
/* eslint-disable @typescript-eslint/no-unsafe-return */
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
/* eslint-disable @typescript-eslint/no-unsafe-call */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */
import {
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PermissionsService } from '../rbac/permissions.service';
import { PrismaService } from '../../prisma/prisma.service';

import { Observable, Subject } from 'rxjs';
import { filter, map } from 'rxjs/operators';

// READ/UNREAD STATE MUST BE PER-RECIPIENT (RBAC foundation phase, section
// 16) — every method below reads/writes NotificationRecipient, never the
// legacy AdminNotification.isRead column (see that column's own comment in
// schema.prisma — it's kept only as the one-time migration snapshot, not a
// live field anymore).
interface NotificationEvent {
  recipientUserId: string;
  notification: {
    id: string;
    type: string;
    message: string;
    relatedId: string | null;
    relatedType: string | null;
    link: string | null;
    createdAt: Date;
  };
}

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly permissions?: PermissionsService,
  ) {}

  // REAL-TIME NOTIFICATION ARCHITECTURE (section 15) — a plain in-process
  // RxJS Subject is enough for "push new notifications to whichever admins
  // currently have an SSE connection open on this instance" without adding
  // a message broker; this is a single-process NestJS app (BullMQ/Redis
  // already handle genuinely distributed work elsewhere — see
  // queue.module.ts), so nothing beyond this is warranted for this
  // foundation phase. If bikubuy is ever horizontally scaled across multiple
  // API instances, this would need to become a Redis pub/sub channel
  // instead — noted here rather than built now (see final report).
  private readonly events$ = new Subject<NotificationEvent>();

  // NotificationsController.stream() subscribes to this, filtered to the
  // requesting admin's own userId, and never fetches anyone else's events.
  //
  // MULTI-INSTANCE: events$ is process-local, so a notification created on instance A would never
  // reach an admin whose stream is connected to instance B. The notification is ALWAYS persisted first
  // (that is the source of truth), and each instance additionally polls PostgreSQL for new recipient
  // rows addressed to the admins connected to IT, but only while it has at least one open stream. One
  // indexed query every 4 s per instance (zero when nobody is connected); no Redis involved, so a Redis
  // outage cannot affect it. Events already delivered locally are de-duplicated.
  streamFor(userId: string) {
    return new Observable<NotificationEvent['notification']>((subscriber) => {
      this.addStream(userId);
      const sub = this.events$
        .pipe(
          filter((event) => event.recipientUserId === userId),
          map((event) => event.notification),
        )
        .subscribe(subscriber);
      return () => {
        sub.unsubscribe();
        this.removeStream(userId);
      };
    });
  }

  private static readonly POLL_MS = 4000;
  private static readonly PAGE = 200;
  private static readonly MAX_PAGES_PER_TICK = 5;
  // Re-read this much history each tick: a row whose transaction committed late (its createdAt is older
  // than rows already seen) is still found. Duplicates are removed by `delivered`.
  private static readonly OVERLAP_MS = 30_000;
  private streams = new Map<string, number>();
  private poller: NodeJS.Timeout | null = null;
  // Everything up to this instant has been fully drained (minus OVERLAP_MS safety re-read).
  private watermark = new Date();
  // When one tick could not drain all rows (>= PAGE * MAX_PAGES), continue exactly here next tick.
  private resume: { createdAt: Date; id: string } | null = null;
  private delivered = new Set<string>(); // `${userId}:${notificationId}` already emitted on this instance
  private polling = false;

  private markDelivered(userId: string, notificationId: string): boolean {
    const key = `${userId}:${notificationId}`;
    if (this.delivered.has(key)) return false;
    this.delivered.add(key);
    if (this.delivered.size > 20_000)
      this.delivered.delete(this.delivered.values().next().value as string);
    return true;
  }

  private addStream(userId: string) {
    this.streams.set(userId, (this.streams.get(userId) ?? 0) + 1);
    if (!this.poller) {
      // small look-back so an event created while this admin was reconnecting is not missed
      this.watermark = new Date(Date.now() - 15_000);
      this.resume = null;
      this.poller = setInterval(
        () => void this.pollOtherInstances(),
        NotificationsService.POLL_MS,
      );
      this.poller.unref?.();
    }
  }

  private removeStream(userId: string) {
    const n = (this.streams.get(userId) ?? 1) - 1;
    if (n <= 0) this.streams.delete(userId);
    else this.streams.set(userId, n);
    if (this.streams.size === 0 && this.poller) {
      clearInterval(this.poller);
      this.poller = null;
    }
  }

  onModuleDestroy() {
    if (this.poller) clearInterval(this.poller);
  }

  /**
   * Reads recipient rows with a STABLE compound cursor (createdAt, id): ordered by (createdAt, id) and
   * continued with "createdAt > c OR (createdAt = c AND id > cid)", so any number of rows sharing one
   * timestamp are neither skipped nor repeated across pages. A tick drains up to PAGE x MAX_PAGES rows;
   * if more remain it resumes from the exact cursor on the next tick (the watermark only advances once
   * everything was drained, so nothing is lost).
   */
  private async pollOtherInstances() {
    if (this.polling || this.streams.size === 0) return;
    this.polling = true;
    try {
      const users = [...this.streams.keys()];
      let cursor = this.resume ?? {
        createdAt: new Date(
          this.watermark.getTime() - NotificationsService.OVERLAP_MS,
        ),
        id: '',
      };
      let maxSeen = this.watermark;
      let drained = false;
      for (
        let page = 0;
        page < NotificationsService.MAX_PAGES_PER_TICK;
        page++
      ) {
        const rows = await this.prisma.notificationRecipient.findMany({
          where: {
            userId: { in: users },
            OR: [
              { createdAt: { gt: cursor.createdAt } },
              { createdAt: cursor.createdAt, id: { gt: cursor.id } },
            ],
          },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          take: NotificationsService.PAGE,
          include: { notification: true },
        });
        for (const r of rows) {
          if (
            this.streams.has(r.userId) &&
            this.markDelivered(r.userId, r.notificationId)
          ) {
            const n = r.notification;
            this.events$.next({
              recipientUserId: r.userId,
              notification: {
                id: n.id,
                type: n.type,
                message: n.message,
                relatedId: n.relatedId,
                relatedType: n.relatedType,
                link: n.link,
                createdAt: n.createdAt,
              },
            });
          }
          if (r.createdAt > maxSeen) maxSeen = r.createdAt;
        }
        if (rows.length > 0) {
          const last = rows[rows.length - 1];
          cursor = { createdAt: last.createdAt, id: last.id };
        }
        if (rows.length < NotificationsService.PAGE) {
          drained = true;
          break;
        }
      }
      if (drained) {
        this.watermark = maxSeen;
        this.resume = null;
      } else {
        this.resume = cursor; // more to read: continue from here next tick
      }
    } catch (err) {
      this.logger.debug(
        `Notification poll skipped: ${err instanceof Error ? err.message : err}`,
      );
    } finally {
      this.polling = false;
    }
  }

  // ==========================================
  // NEWLY ADDED: CREATE & NOTIFY METHODS
  // ==========================================

  /**
   * Create a new notification and fan-out to all eligible recipients
   * based on permissions or specific user IDs.
   *
   * The Prisma model is `AdminNotification` (delegate `adminNotification`). This method used to call
   * `prisma.notification`, which does not exist, so EVERY call threw a TypeError ("Cannot read properties of
   * undefined (reading 'create')") — the `as any` cast hid it from the compiler. For storefront checkout that
   * TypeError surfaced as HTTP 500 AFTER the order had already been committed.
   *
   * `dedupeKey` is persisted (column is UNIQUE): the same event can never notify twice, and a repeat call
   * returns the existing notification without fanning out again.
   */
  async create(data: {
    type: string;
    message: string;
    relatedType?: string;
    relatedId?: string;
    link?: string;
    permission?: string;
    userIds?: string[];
    dedupeKey?: string;
  }) {
    let notification: any;
    try {
      notification = await this.prisma.adminNotification.create({
        data: {
          type: data.type,
          message: data.message,
          relatedType: data.relatedType || null,
          relatedId: data.relatedId || null,
          link: data.link || null,
          dedupeKey: data.dedupeKey || null,
        },
      });
    } catch (err) {
      // Unique dedupeKey hit: this event was already notified. Not an error, and no second fan-out.
      if (
        data.dedupeKey &&
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        return this.prisma.adminNotification.findUnique({
          where: { dedupeKey: data.dedupeKey },
        });
      }
      throw err;
    }

    // Which users receive it: explicit ids, else everyone holding the permission.
    let recipientUserIds: string[] = data.userIds || [];

    // Callers that name neither users nor a permission (contact message, backup failure, campaign
    // reminder) previously produced a notification with zero recipients, i.e. nobody ever saw it.
    // Default to everyone allowed to view notifications (the same gate as the stream/list endpoints).
    const permissionKey = data.permission ?? 'notifications.view';
    if (recipientUserIds.length === 0 && this.permissions) {
      const usersWithPermission =
        (await this.permissions.findUsersWithPermission(permissionKey)) ?? [];
      recipientUserIds = usersWithPermission.map((u) => u.id);
    }
    recipientUserIds = [...new Set(recipientUserIds)];

    // Persist the recipient rows, then push to open SSE streams.
    if (recipientUserIds.length > 0) {
      const recipientData = recipientUserIds.map((userId: string) => ({
        notificationId: notification.id as string,
        userId,
        isRead: false,
      }));

      await this.prisma.notificationRecipient.createMany({
        data: recipientData,
        skipDuplicates: true,
      });

      for (const userId of recipientUserIds) {
        this.events$.next({
          recipientUserId: userId,
          notification: {
            id: notification.id as string,
            type: notification.type as string,
            message: notification.message as string,
            relatedId: notification.relatedId as string | null,
            relatedType: notification.relatedType as string | null,
            link: notification.link as string | null,
            createdAt: notification.createdAt as Date,
          },
        });
      }
    }

    return notification;
  }

  /**
   * Alias method to support .notify(...) calls across different services.
   */
  async notify(data: Parameters<NotificationsService['create']>[0]) {
    return this.create(data);
  }

  /**
   * Fire-and-log variant for callers whose primary operation has ALREADY COMMITTED (e.g. order checkout):
   * a notification problem must never turn that success into a failure. Never throws; returns null on failure.
   */
  async notifyBestEffort(
    data: Parameters<NotificationsService['create']>[0],
  ): Promise<unknown | null> {
    try {
      return await this.create(data);
    } catch (err) {
      this.logger.error(
        `Admin notification (${data.type}) could not be recorded: ${err instanceof Error ? err.message : err}`,
      );
      return null;
    }
  }

  // ==========================================

  async findAll(
    userId: string,
    params?: { page?: number; limit?: number; isRead?: boolean },
  ) {
    const page = params?.page ?? 1;
    const limit = params?.limit ?? 20;
    const skip = (page - 1) * limit;

    const where = {
      userId,
      ...(params?.isRead !== undefined ? { isRead: params.isRead } : {}),
    };

    const [recipientRows, total, unreadCount] = await Promise.all([
      this.prisma.notificationRecipient.findMany({
        where,
        skip,
        take: limit,
        orderBy: { notification: { createdAt: 'desc' } },
        include: { notification: true },
      }),
      this.prisma.notificationRecipient.count({ where }),
      this.prisma.notificationRecipient.count({
        where: { userId, isRead: false },
      }),
    ]);

    const data = recipientRows.map((r) => ({
      id: r.notification.id,
      type: r.notification.type,
      message: r.notification.message,
      relatedId: r.notification.relatedId,
      relatedType: r.notification.relatedType,
      link: r.notification.link,
      createdAt: r.notification.createdAt,
      isRead: r.isRead,
      readAt: r.readAt,
    }));

    return {
      data,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
        unreadCount,
      },
    };
  }

  async unreadCount(userId: string) {
    const count = await this.prisma.notificationRecipient.count({
      where: { userId, isRead: false },
    });
    return { count };
  }

  // NOTIFICATION READ/UNREAD AUTHORIZATION FIX (correction pass, item 2) —
  // this used to upsert, which meant ANY authenticated user who merely knew
  // (or guessed/enumerated) a notificationId could create a
  // NotificationRecipient row for themselves and mark it read/unread, even
  // though they were never actually fanned out to as a recipient at
  // creation time (see create() above). A user must only be able to
  // mutate a recipient row that already belongs to them — never create one
  // out of thin air just by calling this endpoint. Returns NotFoundException
  // (not Forbidden) whether the notification doesn't exist at all or simply
  // isn't theirs, so this never confirms to a non-recipient that a given
  // notification ID exists.
  private async setRead(
    userId: string,
    notificationId: string,
    isRead: boolean,
  ) {
    const existing = await this.prisma.notificationRecipient.findUnique({
      where: { notificationId_userId: { notificationId, userId } },
    });
    if (!existing) {
      throw new NotFoundException('Notification not found');
    }

    return this.prisma.notificationRecipient.update({
      where: { notificationId_userId: { notificationId, userId } },
      data: { isRead, readAt: isRead ? new Date() : null },
    });
  }

  markRead(userId: string, notificationId: string) {
    return this.setRead(userId, notificationId, true);
  }

  // MUST BE ABLE TO MARK UNREAD (section 14) — the old system had no way to
  // do this at all.
  markUnread(userId: string, notificationId: string) {
    return this.setRead(userId, notificationId, false);
  }

  async markAllRead(userId: string) {
    await this.prisma.notificationRecipient.updateMany({
      where: { userId, isRead: false },
      data: { isRead: true, readAt: new Date() },
    });
    return { success: true };
  }
}
