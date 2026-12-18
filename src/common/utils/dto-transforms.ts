import type { TransformFnParams } from 'class-transformer';

/**
 * Query-string boolean ("true"/"false"/"1"/"0"; real booleans pass through).
 *
 * Reads the RAW value from `obj[key]` on purpose: the app-wide ValidationPipe
 * runs with `enableImplicitConversion`, which turns the string "false" into
 * `true` (Boolean("false")) BEFORE a @Transform receives `value`. Anything
 * unrecognised is returned untouched so @IsBoolean() rejects it with a 400.
 */
export const toBooleanQuery = ({ obj, key, value }: TransformFnParams): unknown => {
  const raw: unknown = (obj as Record<string, unknown> | undefined)?.[key] ?? value;
  if (raw === true || raw === 'true' || raw === '1') return true;
  if (raw === false || raw === 'false' || raw === '0') return false;
  if (raw === '' || raw === undefined || raw === null) return undefined;
  return raw;
};

/** Trim string input; leave everything else for the validators to judge. */
export const trimString = ({ value }: TransformFnParams): unknown =>
  typeof value === 'string' ? value.trim() : value;

/** Trim + lowercase (admin-typed slugs). */
export const trimLower = ({ value }: TransformFnParams): unknown =>
  typeof value === 'string' ? value.trim().toLowerCase() : value;

/**
 * Condition for @ValidateIf on OPTIONAL TEXT/URL fields that may be cleared
 * with an empty string: validation is skipped for undefined / null / "" (the
 * service turns "" into NULL) but a wrong type (number, object…) is still
 * validated and rejected instead of crashing the service.
 */
export const isPresent = (_object: unknown, value: unknown): boolean =>
  value !== undefined && value !== null && value !== '';

/** Comma-separated id list from a query string -> unique, trimmed, capped. */
export function parseIdList(csv: string | undefined, max = 200): string[] {
  if (!csv) return [];
  return Array.from(
    new Set(
      csv
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ).slice(0, max);
}
