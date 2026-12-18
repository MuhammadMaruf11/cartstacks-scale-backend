// PHASE 11EK - PLATFORM RULES for the unified order create / edit. PURE (no Nest / Prisma imports): the service enforces them
// on the server, the unit test proves them, and the order form mirrors the same table in the browser (the server is always the
// authority).
//
// Two kinds of order exist (see classifyOrderKind): WEBSITE (Bikubuy storefront / staff-entered website orders; they HOLD
// stock) and THIRD_PARTY (placed on another platform; stock-neutral). The platform an order belongs to follows from its kind:
//
//   R1  A WEBSITE order stays on the Website platform for ever. Any attempt to give it another platform is refused.
//   R2  A THIRD_PARTY order may be moved to ANOTHER third-party platform (a different channel and/or platform name) only while
//       it is PENDING or CONFIRMED, i.e. before packing starts. The new platform name must be valid, and the new platform must
//       not already hold the same platform order id (checked in the database transaction by the service).
//   R3  A THIRD_PARTY order may be converted to WEBSITE only while it is PENDING or CONFIRMED, UNPAID, with no payment record
//       and no invoice, never deleted / offloaded, and only after the user confirmed it (it starts holding Bikubuy stock, so
//       the units are deducted atomically and the conversion fails as a whole when stock is short).
//   R4  Nothing can be moved INTO a third-party platform from Website (that is R1), and BIKUBUY can never be chosen as a
//       third-party channel on create (website orders are created as website orders).
//
// Everything is judged on the order's state at the moment of the edit; the service calls these functions again under the row lock.

import { cleanPlatformName, normalizePlatformKey } from './order-platform.util';

export const WEBSITE_PLATFORM = 'BIKUBUY';
export const THIRD_PARTY_CHANNELS = ['FACEBOOK', 'INSTAGRAM', 'WHATSAPP', 'TIKTOK', 'WEBSITE', 'OTHER'] as const;
export type ThirdPartyChannel = (typeof THIRD_PARTY_CHANNELS)[number];

/** Statuses in which a third-party order may change platform or be converted (nothing has been packed or shipped yet). */
export const PLATFORM_CHANGE_STATUSES = ['PENDING', 'CONFIRMED'] as const;

/** Channels that default their platform name to the channel itself (a Facebook order is on "Facebook"). */
export const CHANNEL_DEFAULT_NAME: Partial<Record<ThirdPartyChannel, string>> = {
  FACEBOOK: 'Facebook',
  INSTAGRAM: 'Instagram',
  WHATSAPP: 'WhatsApp',
  TIKTOK: 'TikTok',
};

const SOURCE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{1,58}[A-Za-z0-9]$/;
export const SOURCE_NAME_MESSAGE = 'The platform name must be 3-60 characters: letters, numbers, space, . _ -';

export type PlatformCode =
  | 'WEBSITE_PLATFORM_LOCKED'
  | 'CONFIRM_CONVERSION'
  | 'CONVERSION_NOT_ALLOWED'
  | 'PLATFORM_CHANGE_NOT_ALLOWED'
  | 'INVALID_PLATFORM';

export interface PlatformSubject {
  kind: 'WEBSITE' | 'THIRD_PARTY';
  status: string;
  paymentStatus: string;
  hasInvoice: boolean;
  paymentCount: number;
  deleted?: boolean;
  offloaded?: boolean;
  sourcePlatform: string | null;
  sourceName: string | null;
  externalOrderId?: string | null;
}

export interface PlatformRequest {
  sourcePlatform?: string | null;
  sourceName?: string | null;
  confirmConvertToWebsite?: boolean;
}

export type PlatformDecision =
  | { action: 'NONE' }
  | { action: 'RETARGET'; sourcePlatform: ThirdPartyChannel; sourceName: string; identityChanged: boolean }
  | { action: 'CONVERT_TO_WEBSITE' };

export interface PlatformVerdict {
  decision: PlatformDecision;
  problems: string[];
  code?: PlatformCode;
}

const upper = (v: unknown) => (typeof v === 'string' ? v.trim().toUpperCase() : '');

/** null = the order may be converted to the Website platform, otherwise the reason (safe fixed text). */
export function websiteConversionBlocker(o: PlatformSubject): string | null {
  if (o.kind !== 'THIRD_PARTY') return 'This order is already a website order';
  if (o.deleted) return 'A deleted order cannot be converted; restore it first';
  if (o.offloaded) return 'An offloaded order cannot be converted; restore it from offloading first';
  if (!(PLATFORM_CHANGE_STATUSES as readonly string[]).includes(o.status)) {
    return `A third-party order can only be converted to a website order while it is ${PLATFORM_CHANGE_STATUSES.join(' or ')} (this order is ${o.status})`;
  }
  if (o.hasInvoice) return 'An invoice has already been issued for this order, so it cannot be converted to a website order';
  if (o.paymentStatus !== 'UNPAID' || o.paymentCount > 0) {
    return 'A payment is already recorded for this order, so it cannot be converted to a website order';
  }
  return null;
}

/**
 * Decides what a requested platform means for an order. `problems` empty = the request is allowed (the service still verifies
 * the database-level facts: duplicate platform order id, stock for a conversion). A request that names the platform the order
 * already has is NONE (an unchanged form re-submits its current values).
 */
export function decidePlatformChange(subject: PlatformSubject, req: PlatformRequest): PlatformVerdict {
  const givenPlatform = upper(req.sourcePlatform);
  const givenName = req.sourceName === undefined || req.sourceName === null ? '' : cleanPlatformName(req.sourceName);
  const nameProvidedButUnusable = typeof req.sourceName === 'string' && req.sourceName.trim() !== '' && givenName === '';
  const curPlatform = upper(subject.sourcePlatform);
  const curName = cleanPlatformName(subject.sourceName ?? '');

  const platformTouched = givenPlatform !== '' && givenPlatform !== curPlatform;
  // a name only counts as "given" when it means something (BIKUBUY keeps no custom name)
  const nameTouched = givenName !== '' && normalizePlatformKey(givenName) !== normalizePlatformKey(curName);
  const toWebsite = givenPlatform === WEBSITE_PLATFORM;

  if (subject.kind === 'WEBSITE') {
    // R1. Staff-entered website orders created before 11EK may carry another channel: they keep it, but it can never change.
    if (platformTouched || (nameTouched && !toWebsite)) {
      return {
        decision: { action: 'NONE' },
        code: 'WEBSITE_PLATFORM_LOCKED',
        problems: ['A website order always stays on the Website platform. It cannot be moved to another platform.'],
      };
    }
    return { decision: { action: 'NONE' }, problems: [] };
  }

  // ---- third-party order
  if (nameProvidedButUnusable) return { decision: { action: 'NONE' }, code: 'INVALID_PLATFORM', problems: [SOURCE_NAME_MESSAGE] };

  if (toWebsite) {
    // R3
    const blocker = websiteConversionBlocker(subject);
    if (blocker) return { decision: { action: 'NONE' }, code: 'CONVERSION_NOT_ALLOWED', problems: [blocker] };
    if (req.confirmConvertToWebsite !== true) {
      return {
        decision: { action: 'NONE' },
        code: 'CONFIRM_CONVERSION',
        problems: ['Converting to a website order deducts the order\'s items from website stock and cannot be undone. Confirm the conversion to continue.'],
      };
    }
    return { decision: { action: 'CONVERT_TO_WEBSITE' }, problems: [] };
  }

  if (!platformTouched && !nameTouched) return { decision: { action: 'NONE' }, problems: [] };

  // R2
  if (givenPlatform !== '' && !(THIRD_PARTY_CHANNELS as readonly string[]).includes(givenPlatform)) {
    return {
      decision: { action: 'NONE' },
      code: 'INVALID_PLATFORM',
      problems: [`The platform must be one of ${THIRD_PARTY_CHANNELS.join(', ')}, or Website to convert the order`],
    };
  }
  if (!(PLATFORM_CHANGE_STATUSES as readonly string[]).includes(subject.status)) {
    return {
      decision: { action: 'NONE' },
      code: 'PLATFORM_CHANGE_NOT_ALLOWED',
      problems: [`The platform of a third-party order can only be changed while it is ${PLATFORM_CHANGE_STATUSES.join(' or ')} (this order is ${subject.status})`],
    };
  }
  if (subject.deleted || subject.offloaded) {
    return { decision: { action: 'NONE' }, code: 'PLATFORM_CHANGE_NOT_ALLOWED', problems: ['A deleted or offloaded order cannot change platform'] };
  }
  const nextChannel = (givenPlatform || curPlatform || 'OTHER') as ThirdPartyChannel;
  let nextName = givenName || curName;
  if (!nextName) nextName = CHANNEL_DEFAULT_NAME[nextChannel] ?? '';
  if (!SOURCE_NAME_RE.test(nextName)) return { decision: { action: 'NONE' }, code: 'INVALID_PLATFORM', problems: [SOURCE_NAME_MESSAGE] };
  const identityChanged = normalizePlatformKey(nextName) !== normalizePlatformKey(curName);
  if (identityChanged && !String(subject.externalOrderId ?? '').trim()) {
    return { decision: { action: 'NONE' }, code: 'PLATFORM_CHANGE_NOT_ALLOWED', problems: ['This order has no platform order id, so it cannot be re-assigned to another platform name'] };
  }
  return { decision: { action: 'RETARGET', sourcePlatform: nextChannel, sourceName: nextName, identityChanged }, problems: [] };
}

export interface CreatePlatformInput {
  sourcePlatform?: string | null;
  sourceName?: string | null;
  sourceUrl?: string | null;
  externalOrderId?: string | null;
}

export type CreatePlatformResult =
  | { problems: string[] }
  | { problems: []; kind: 'WEBSITE' }
  | { problems: []; kind: 'THIRD_PARTY'; sourcePlatform: ThirdPartyChannel; sourceName: string };

/**
 * Create-time platform selection (single form for both kinds). BIKUBUY creates a WEBSITE order and carries no external
 * platform data; any other channel creates a THIRD_PARTY order and needs a valid platform name (the four social channels
 * default it to the channel name).
 */
export function resolveCreatePlatform(input: CreatePlatformInput): CreatePlatformResult {
  const platform = upper(input.sourcePlatform);
  if (!platform) return { problems: ['Select the platform of this order'] };
  if (platform === WEBSITE_PLATFORM) {
    const extra: string[] = [];
    if (cleanPlatformName(input.sourceName ?? '') !== '') extra.push('A website order has no external platform name');
    if (String(input.sourceUrl ?? '').trim() !== '') extra.push('A website order has no external platform link');
    if (String(input.externalOrderId ?? '').trim() !== '') extra.push('A website order has no external platform order id (CartStacks Scale assigns its number)');
    return extra.length ? { problems: extra } : { problems: [], kind: 'WEBSITE' };
  }
  if (!(THIRD_PARTY_CHANNELS as readonly string[]).includes(platform)) {
    return { problems: [`The platform must be Website or one of ${THIRD_PARTY_CHANNELS.join(', ')}`] };
  }
  const channel = platform as ThirdPartyChannel;
  const name = cleanPlatformName(input.sourceName ?? '') || (CHANNEL_DEFAULT_NAME[channel] ?? '');
  if (!name) return { problems: ['Enter the platform name (for example Daraz)'] };
  if (!SOURCE_NAME_RE.test(name)) return { problems: [SOURCE_NAME_MESSAGE] };
  return { problems: [], kind: 'THIRD_PARTY', sourcePlatform: channel, sourceName: name };
}

/** Platform order id used when a third-party order is recorded without one (a chat / phone order that has no platform id). */
export function generatedPlatformOrderId(now: Date, random: () => number = Math.random): string {
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  const stamp = `${now.getUTCFullYear()}${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}${p(now.getUTCHours())}${p(now.getUTCMinutes())}${p(now.getUTCSeconds())}`;
  const suffix = Math.floor(random() * 36 ** 4).toString(36).toUpperCase().padStart(4, '0');
  return `MANUAL-${stamp}-${suffix}`;
}
