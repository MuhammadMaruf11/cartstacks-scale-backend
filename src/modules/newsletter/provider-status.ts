import { cleanEnv, readSmtpEnv, type EnvSource } from '../../config/smtp.config';

// Pure (no I/O, no Nest) description of how each newsletter provider is configured. The three providers are
// evaluated completely independently: one provider's missing or broken settings can never change another's result.
// Only variable NAMES and fixed explanations are returned - never values.

export type ProviderState = 'CONFIGURED' | 'NOT_CONFIGURED' | 'INVALID';
export type ChannelName = 'EMAIL' | 'WHATSAPP' | 'SMS';

export interface ProviderStatus {
  channel: ChannelName;
  state: ProviderState;
  /** required variables that are not set (names only) */
  missing: string[];
  /** blocking problems with the values that ARE set (explanations only, no values) */
  problems: string[];
  /** non-blocking hints */
  warnings: string[];
  /** e.g. SMS provider kind */
  mode?: string;
  /** one-line summary for the admin */
  message: string;
  /** EMAIL only: per-provider health (names/states/codes, never secrets) */
  providers?: unknown[];
}

const get = (src: EnvSource, k: string) => cleanEnv(typeof src === 'function' ? src(k) : src[k]);

// Placeholders copied from .env.example that were never replaced.
const PLACEHOLDER = /^(your[-_ ].*|<.+>|change-?me|xxx+|todo|placeholder)$/i;
const isPlaceholder = (v: string) => PLACEHOLDER.test(v) || /@example\.(com|org|net)$/i.test(v);
const looksEmail = (v: string) => /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]{2,}$/.test(v);

function finish(channel: ChannelName, missing: string[], problems: string[], warnings: string[], mode?: string): ProviderStatus {
  const state: ProviderState = problems.length ? 'INVALID' : missing.length ? 'NOT_CONFIGURED' : 'CONFIGURED';
  const label = channel === 'EMAIL' ? 'Email (SMTP)' : channel === 'WHATSAPP' ? 'WhatsApp' : 'SMS';
  const message =
    state === 'CONFIGURED'
      ? `${label} is configured`
      : state === 'INVALID'
        ? `${label} configuration is invalid: ${problems.join('; ')}`
        : `${label} is not configured: missing ${missing.join(', ')}`;
  return { channel, state, missing, problems, warnings, mode, message };
}

export function describeEmail(src: EnvSource): ProviderStatus {
  const e = readSmtpEnv(src);
  const missing: string[] = [];
  const problems: string[] = [];
  const warnings: string[] = [];
  if (!e.host) {
    missing.push('SMTP_HOST');
    if (e.user || e.password) warnings.push('SMTP_USER/SMTP_PASSWORD are set but SMTP_HOST is not - check the variable name spelling and that the server was restarted');
  } else {
    if (isPlaceholder(e.host)) problems.push('SMTP_HOST still contains a placeholder from .env.example');
    if (!Number.isInteger(e.port) || e.port < 1 || e.port > 65535) problems.push('SMTP_PORT must be a number between 1 and 65535');
    if (!!e.user !== !!e.password) problems.push(e.user ? 'SMTP_USER is set but SMTP_PASSWORD is missing' : 'SMTP_PASSWORD is set but SMTP_USER is missing');
    if (e.user && isPlaceholder(e.user)) problems.push('SMTP_USER still contains a placeholder from .env.example');
    if (e.password && isPlaceholder(e.password)) problems.push('SMTP_PASSWORD still contains a placeholder from .env.example');
    if (!looksEmail(e.fromAddress)) problems.push('SMTP_FROM_ADDRESS is not a valid email address');
    else if (/@example\.(com|org|net)$/i.test(e.fromAddress)) warnings.push('SMTP_FROM_ADDRESS still uses an example.com address; most providers reject it');
    if (!e.user && !e.password) warnings.push('No SMTP_USER/SMTP_PASSWORD: only valid for a relay that needs no login');
    if (e.port === 465 && !e.secure) warnings.push('Port 465 normally needs SMTP_SECURE=true');
    if (e.port === 587 && e.secure) warnings.push('Port 587 normally uses SMTP_SECURE=false (STARTTLS)');
    if (e.aliases.length) warnings.push(`Using alias variable(s): ${e.aliases.join(', ')}`);
  }
  return finish('EMAIL', missing, problems, warnings);
}

export function describeWhatsApp(src: EnvSource): ProviderStatus {
  const id = get(src, 'WHATSAPP_PHONE_NUMBER_ID');
  const token = get(src, 'WHATSAPP_ACCESS_TOKEN');
  const template = get(src, 'WHATSAPP_TEMPLATE_NAME');
  const lang = get(src, 'WHATSAPP_TEMPLATE_LANG');
  const missing: string[] = [];
  const problems: string[] = [];
  const warnings: string[] = [];
  if (!id) missing.push('WHATSAPP_PHONE_NUMBER_ID');
  else if (!/^\d{5,25}$/.test(id)) problems.push('WHATSAPP_PHONE_NUMBER_ID must be the numeric Phone number ID from Meta (not the phone number itself)');
  if (!token) missing.push('WHATSAPP_ACCESS_TOKEN');
  else if (isPlaceholder(token)) problems.push('WHATSAPP_ACCESS_TOKEN still contains a placeholder');
  if (template && !/^[a-z0-9_]{1,512}$/.test(template)) problems.push('WHATSAPP_TEMPLATE_NAME must be lowercase letters, digits and underscores');
  if (lang && !/^[a-z]{2}(_[A-Z]{2})?$/.test(lang)) problems.push('WHATSAPP_TEMPLATE_LANG must look like "en" or "en_US"');
  if (!template && !missing.length && !problems.length) warnings.push('No WHATSAPP_TEMPLATE_NAME: plain text is only delivered inside an open 24-hour customer conversation; newsletters normally need an approved template');
  return finish('WHATSAPP', missing, problems, warnings);
}

export function describeSms(src: EnvSource): ProviderStatus {
  const raw = get(src, 'SMS_PROVIDER');
  const provider = raw?.toLowerCase();
  const missing: string[] = [];
  const problems: string[] = [];
  const warnings: string[] = [];
  if (!provider) {
    missing.push('SMS_PROVIDER');
    if (get(src, 'TWILIO_ACCOUNT_SID') || get(src, 'SMS_API_URL')) warnings.push('Provider credentials are set but SMS_PROVIDER (twilio or http) is not');
    return finish('SMS', missing, problems, warnings);
  }
  if (provider !== 'twilio' && provider !== 'http') {
    problems.push('SMS_PROVIDER must be "twilio" or "http"');
    return finish('SMS', missing, problems, warnings);
  }
  const sender = get(src, 'SMS_SENDER');
  if (!sender) missing.push('SMS_SENDER');
  if (provider === 'twilio') {
    const sid = get(src, 'TWILIO_ACCOUNT_SID');
    const tok = get(src, 'TWILIO_AUTH_TOKEN');
    if (!sid) missing.push('TWILIO_ACCOUNT_SID');
    else if (!/^AC[0-9a-fA-F]{32}$/.test(sid)) problems.push('TWILIO_ACCOUNT_SID must look like AC followed by 32 hex characters');
    if (!tok) missing.push('TWILIO_AUTH_TOKEN');
    else if (isPlaceholder(tok)) problems.push('TWILIO_AUTH_TOKEN still contains a placeholder');
  } else {
    const url = get(src, 'SMS_API_URL');
    if (!url) missing.push('SMS_API_URL');
    else {
      let ok = false;
      try {
        ok = /^https?:$/.test(new URL(url.replace(/\{(to|message|sender)\}/g, 'x')).protocol);
      } catch {
        ok = false;
      }
      if (!ok) problems.push('SMS_API_URL must be a valid http(s) URL');
      else if (!url.includes('{to}')) problems.push('SMS_API_URL must contain the {to} placeholder (and normally {message}, {sender})');
      else if (!url.startsWith('https://')) warnings.push('SMS_API_URL is not https - the API key would travel unencrypted');
    }
  }
  return finish('SMS', missing, problems, warnings, provider);
}

/** Never throws: a bug or odd value in one provider's check must not affect the others. */
export function describeAll(src: EnvSource): Record<ChannelName, ProviderStatus> {
  const safe = (channel: ChannelName, fn: (s: EnvSource) => ProviderStatus): ProviderStatus => {
    try {
      return fn(src);
    } catch {
      return { channel, state: 'INVALID', missing: [], problems: ['The configuration could not be read'], warnings: [], message: `${channel} configuration could not be read` };
    }
  };
  return { EMAIL: safe('EMAIL', describeEmail), WHATSAPP: safe('WHATSAPP', describeWhatsApp), SMS: safe('SMS', describeSms) };
}
