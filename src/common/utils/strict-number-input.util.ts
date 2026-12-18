// MINI PHASE 00D - strict numeric input for money / percentage DTO fields. PURE (no Nest / class-transformer imports) so it
// runs under plain `node --test`.
//
// WHY: the multipart product form sends numbers as strings, so DTO fields use a @Transform to turn "4500" into 4500. The old
// shared transformNumber did that with Number(value), and Number() is far too forgiving: "   " -> 0, true -> 1, [] -> 0,
// "0x10" -> 16, "1e3" -> 1000. Those became valid numbers BEFORE @IsWholePrice ran, so a malformed manual final price (or
// price) could be stored as a real amount. This transform converts ONLY a plain decimal string ("4500", "2.88", " 12 ") and
// hands every other value back UNCHANGED so the validator judges exactly what the client sent and rejects it.
//
//   undefined / null / "" / "   "  -> undefined   (blank = "not provided"; an optional field is skipped, a required one fails)
//   4500 (number)                   -> 4500        (NaN / Infinity stay and are rejected by the validators)
//   "4500", " 4500 ", "2.88"        -> 4500, 4500, 2.88 (a decimal stays a decimal: IsWholePrice rejects "12.5", checkPercent keeps 2.88)
//   "-5", "abc", "1e3", "0x10", "+5"-> unchanged string  -> rejected by the validator
//   true, false, [], [7], {}        -> unchanged        -> rejected by the validator

const PLAIN_DECIMAL = /^\d+(\.\d+)?$/;

export function strictNumberInput(value: unknown): unknown {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') {
    const t = value.trim();
    if (t === '') return undefined;
    return PLAIN_DECIMAL.test(t) ? Number(t) : value;
  }
  return value;
}

/**
 * class-transformer @Transform adapter: `@Transform(transformStrictNumber)`.
 * Read the original request property from `obj` because the global
 * enableImplicitConversion option may coerce a boolean/blank string before
 * custom transforms run for JSON array bodies. Multipart JSON is explicitly
 * constructed as DTO instances and does not have this implicit conversion.
 */
export const transformStrictNumber = ({
  value,
  key,
  obj,
}: {
  value: unknown;
  key?: string;
  obj?: Record<string, unknown>;
}): unknown => {
  const raw =
    obj && key !== undefined && Object.prototype.hasOwnProperty.call(obj, key)
      ? obj[key]
      : value;
  return strictNumberInput(raw);
};
