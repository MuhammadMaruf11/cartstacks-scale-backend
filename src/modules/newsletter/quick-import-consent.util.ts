// PHASE 12B audit fix — the Quick Import (browser-parsed rows → import/preview, import/commit) can OPT CONTACTS IN when the
// admin ticks the consent box and writes an evidence note. Opting in is a consent action, so it needs the separate
// newsletter.manage_consent permission on the SERVER, on both preview and commit (a hidden checkbox is not a control).
// With consent.confirmed false the import only creates contacts without consent and newsletter.manage_contacts is enough.
export const QUICK_IMPORT_CONSENT_PERMISSION = 'newsletter.manage_consent';

export class QuickImportConsentForbiddenError extends Error {
  constructor() {
    super('Confirming marketing consent for an import needs the "Manage consent" permission. Untick the consent box to import the contacts without consent.');
    this.name = 'QuickImportConsentForbiddenError';
  }
}

/** true when the request asks to record consent (the only case that needs the extra permission). */
export const quickImportWantsConsent = (consent?: { confirmed?: unknown } | null): boolean => consent?.confirmed === true;

/**
 * Throws QuickImportConsentForbiddenError when the request asks to record consent and the user does not hold
 * newsletter.manage_consent. A request without consent never needs it. No user id → denied.
 */
export async function assertQuickImportConsentAllowed(
  consent: { confirmed?: unknown } | null | undefined,
  userId: string | null | undefined,
  hasPermission: (userId: string, key: string) => Promise<boolean>,
): Promise<void> {
  if (!quickImportWantsConsent(consent)) return;
  if (!userId || !(await hasPermission(userId, QUICK_IMPORT_CONSENT_PERMISSION))) throw new QuickImportConsentForbiddenError();
}
