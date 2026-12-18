// Pure rules for customer-submitted questions (no Nest / Prisma imports, so plain Node can test them).

/** Display name stored on entries the CartStacks Scale team publishes through "Add FAQ". */
export const ADMIN_FAQ_ASKER_NAME = 'CartStacks Scale Team';

export const QUESTION_MIN_LENGTH = 10;
export const QUESTION_MAX_LENGTH = 500;
export const ASKER_NAME_MIN_LENGTH = 2;
export const ASKER_NAME_MAX_LENGTH = 60;

// Names a shopper may not use, because they would read as the shop itself. Compared after
// lower-casing and dropping everything that is not a letter or digit ("Bikubuy  Team!" === "bikubuyteam").
const RESERVED_ASKER_NAMES = new Set([
  'bikubuy',
  'bikubuyteam',
  'bikubuysupport',
  'bikubuyadmin',
  'bikubuystaff',
  'bikubuyofficial',
]);

const squash = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

export function isReservedAskerName(name: string): boolean {
  return RESERVED_ASKER_NAMES.has(squash(name));
}

// Control characters (except newline / tab) are never legitimate in a question and can break
// log lines, CSV exports and e-mail notifications.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200D\u2060\uFEFF]/g;

/** Plain text only: strips control / zero-width characters and collapses runs of blank lines. */
export function cleanQuestionText(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(CONTROL_CHARS, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** A display name is a single line. */
export function cleanAskerName(raw: string): string {
  return raw
    .replace(CONTROL_CHARS, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export type AskValidation =
  | { ok: true; question: string; name: string }
  | { ok: false; message: string };

/**
 * Re-validates AFTER cleaning (the DTO checks the raw text; cleaning can shorten it, e.g. a
 * question made of zero-width characters). Returns the cleaned values or the message to show.
 */
export function validateAsk(input: { question: string; name: string }): AskValidation {
  const question = cleanQuestionText(input.question);
  const name = cleanAskerName(input.name);
  if (question.length < QUESTION_MIN_LENGTH) {
    return { ok: false, message: `Please write at least ${QUESTION_MIN_LENGTH} characters` };
  }
  if (question.length > QUESTION_MAX_LENGTH) {
    return { ok: false, message: `Please keep your question under ${QUESTION_MAX_LENGTH} characters` };
  }
  if (name.length < ASKER_NAME_MIN_LENGTH) {
    return { ok: false, message: 'Please enter your name' };
  }
  if (name.length > ASKER_NAME_MAX_LENGTH) {
    return { ok: false, message: `Please keep your name under ${ASKER_NAME_MAX_LENGTH} characters` };
  }
  if (isReservedAskerName(name)) {
    return { ok: false, message: 'Please choose a different name' };
  }
  return { ok: true, question, name };
}
