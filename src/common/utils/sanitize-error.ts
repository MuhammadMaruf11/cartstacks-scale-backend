import { sanitizeJobError } from '../../jobs/job-errors';

/** Credential and direct-identifier redaction for server logs and error details. */
export function sanitizeErrorText(value: unknown, max = 500): string {
  return sanitizeJobError(value, max)
    .replace(
      /\b(password|passwd|passphrase|secret|token|authorization|cookie|credential|api.?key)(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&)}\]]+)/gi,
      (match, key: string, separator: string, secret: string) =>
        secret === '***' || secret === '"***"' || secret === "'***'"
          ? match
          : `${key}${separator}***`,
    )
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[email redacted]')
    .replace(/\b01[3-9]\d{8}\b/g, '[phone redacted]')
    .replace(
      /\b(?:\+?\d{1,3}[ .-]?)?\(?\d{2,4}\)?[ .-]\d{3,4}[ .-]\d{3,4}\b/g,
      '[phone redacted]',
    );
}
