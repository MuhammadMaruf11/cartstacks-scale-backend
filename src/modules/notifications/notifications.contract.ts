/** Stable notification type values stored in AdminNotification.type. */
export const NOTIFICATION_TYPES = {
  orderCreated: 'ORDER_CREATED',
  contactMessage: 'CONTACT_MESSAGE',
  question: 'QUESTION',
  backupFailed: 'BACKUP_FAILED',
  campaignReminder: 'campaign-reminder',
} as const;

export type NotificationType =
  (typeof NOTIFICATION_TYPES)[keyof typeof NOTIFICATION_TYPES];

/** Internal producer contract; persisted and HTTP response shapes remain unchanged. */
export interface CreateNotificationInput {
  type: NotificationType;
  message: string;
  relatedType?: string;
  relatedId?: string;
  link?: string;
  permission?: string;
  userIds?: string[];
  dedupeKey?: string;
}

export interface NotificationStreamItem {
  id: string;
  type: string;
  message: string;
  relatedId: string | null;
  relatedType: string | null;
  link: string | null;
  createdAt: Date;
}

export interface NotificationStreamEvent {
  recipientUserId: string;
  notification: NotificationStreamItem;
}
