/** V1.1.0 Task 08 - storage location of the feature configuration inside the existing site_settings table (no new table). */
export const PLATFORM_KEY_PREFIX = '__platform__:';
export const FEATURE_CONFIG_KEY = `${PLATFORM_KEY_PREFIX}feature_config`;
/** Cache key lives under the existing `setting:*` namespace so the Redis outage replay / flush logic already covers it. */
export const FEATURE_CACHE_KEY = `setting:${FEATURE_CONFIG_KEY}`;
/** Reserved namespace: unreachable through the generic /settings API (same pattern as the Task 07 vault namespace). */
export const isReservedPlatformKey = (key: unknown): boolean =>
  typeof key === 'string' && key.startsWith(PLATFORM_KEY_PREFIX);
