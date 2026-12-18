// Single place that reads the SMTP environment (used by configuration.ts AND the newsletter diagnostics, so the two
// can never disagree about what "configured" means).
//
// Existing variables (unchanged): SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASSWORD,
//                                 SMTP_FROM_ADDRESS, SMTP_FROM_NAME
// Accepted aliases (additive, only used when the primary name is not set): SMTP_USERNAME, SMTP_PASS, SMTP_FROM

export type EnvSource =
  Record<string, string | undefined> | ((key: string) => string | undefined);

const get = (src: EnvSource, k: string) =>
  typeof src === 'function' ? src(k) : src[k];

/** Trims and removes ONE pair of matching surrounding quotes (docker env_file / some hosts keep them literally). */
export function cleanEnv(v: string | undefined | null): string | undefined {
  if (v === undefined || v === null) return undefined;
  let s = String(v).trim();
  if (
    s.length >= 2 &&
    ((s.startsWith('"') && s.endsWith('"')) ||
      (s.startsWith("'") && s.endsWith("'")))
  ) {
    s = s.slice(1, -1).trim();
  }
  return s === '' ? undefined : s;
}

const first = (src: EnvSource, ...names: string[]) => {
  for (const n of names) {
    const v = cleanEnv(get(src, n));
    if (v !== undefined) return { value: v, name: n };
  }
  return { value: undefined, name: names[0] };
};

export interface SmtpEnv {
  host?: string;
  port: number;
  portRaw?: string;
  secure: boolean;
  user?: string;
  password?: string;
  fromAddress: string;
  fromName: string;
  /** which alias names were actually used (names only) */
  aliases: string[];
}

/**
 * Reads one SMTP profile. The default prefix `SMTP` is the existing primary profile and behaves exactly as before
 * (including its aliases and the legacy default sender). Any other prefix (e.g. `SMTP2`) is an independent
 * secondary profile read from `<PREFIX>_HOST`, `_PORT`, `_SECURE`, `_USER`, `_PASSWORD`, `_FROM_ADDRESS`,
 * `_FROM_NAME`; it never borrows values from the primary profile, so one profile's mistake cannot affect the other.
 */
export function readSmtpEnv(src: EnvSource, prefix = 'SMTP'): SmtpEnv {
  const primary = prefix === 'SMTP';
  const n = (suffix: string) => `${prefix}_${suffix}`;
  const host = first(src, n('HOST'));
  const portRaw = first(src, n('PORT')).value;
  const port =
    portRaw === undefined
      ? 587
      : /^\d+$/.test(portRaw)
        ? parseInt(portRaw, 10)
        : NaN;
  const secureRaw = first(src, n('SECURE')).value;
  // Explicit <PREFIX>_SECURE wins; otherwise port 465 means implicit TLS (a 465 connection without it just hangs).
  const secure =
    secureRaw !== undefined
      ? /^(true|1|yes|on)$/i.test(secureRaw)
      : port === 465;
  const user = primary
    ? first(src, 'SMTP_USER', 'SMTP_USERNAME')
    : first(src, n('USER'));
  const pass = primary
    ? first(src, 'SMTP_PASSWORD', 'SMTP_PASS')
    : first(src, n('PASSWORD'));
  const from = primary
    ? first(src, 'SMTP_FROM_ADDRESS', 'SMTP_FROM')
    : first(src, n('FROM_ADDRESS'));
  const name = first(src, n('FROM_NAME'));
  const aliases = [user, pass, from]
    .filter(
      (x) =>
        x.value !== undefined &&
        x.name !== n('USER') &&
        x.name !== n('PASSWORD') &&
        x.name !== n('FROM_ADDRESS'),
    )
    .map((x) => x.name);
  return {
    host: host.value,
    port,
    portRaw,
    secure,
    user: user.value,
    password: pass.value,
    fromAddress: from.value ?? (primary ? 'bikubuy@gmail.com' : ''),
    fromName: name.value ?? 'CartStacks Scale',
    aliases,
  };
}

/**
 * Transport options shared by every SMTP sender. The timeouts are deliberately SHORTER than the newsletter
 * dispatcher's stale-lock window (5 min), so a hung server can never leave a message "in flight" past the point
 * where the dispatcher would declare its outcome unknown. nodemailer's own defaults (2 min connect, 10 min socket)
 * are longer than that window.
 */
export const SMTP_TIMEOUTS = {
  connectionTimeout: 15_000,
  greetingTimeout: 15_000,
  socketTimeout: 60_000,
} as const;
