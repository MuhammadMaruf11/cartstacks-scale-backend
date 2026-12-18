import { IsDefined, IsOptional, IsString, Matches, MaxLength, registerDecorator, ValidationOptions } from 'class-validator';
import { checkWholePrice } from '../../../common/utils/integer-price.util';
import { checkExpectedNumber, checkWholeQuantity, REQUEST_ID_PATTERN } from '../product-inline-edit.util';

// MINI PHASE 10. Properties are typed `unknown` on purpose: with the global ValidationPipe's enableImplicitConversion a
// `number` property would turn "", true or "1.5" into 0 / 1 / 1.5 BEFORE validation. `unknown` keeps the raw value so the
// strict rules (MP07 whole price, whole non-negative stock) judge exactly what the client sent.
function check(name: string, test: (v: unknown) => string | null, options?: ValidationOptions) {
  return (object: object, propertyName: string) =>
    registerDecorator({
      name,
      target: object.constructor,
      propertyName,
      options,
      validator: {
        validate: (value: unknown) => test(value) === null,
        defaultMessage: (args) => `${args?.property} ${test(args?.value) ?? 'is invalid'}`,
      },
    });
}
const wholePrice = (v: unknown) => {
  const r = checkWholePrice(v);
  return r.ok ? null : r.reason;
};
const wholeQty = (v: unknown) => {
  const r = checkWholeQuantity(v);
  return r.ok ? null : r.reason;
};
const expected = (v: unknown) => (checkExpectedNumber(v).ok ? null : 'must be the current number shown in the list');

export class InlinePriceDto {
  @IsDefined()
  @check('isInlineWholePrice', wholePrice)
  price!: unknown;

  /** The price the admin saw; the server refuses the save when the stored price is different (stale). */
  @IsDefined()
  @check('isInlineExpectedPrice', expected)
  expectedPrice!: unknown;

  @IsOptional()
  @check('isInlineWholePrice', wholePrice)
  finalPrice?: unknown;

  @IsOptional()
  @check('isInlineExpectedPrice', expected)
  expectedFinalPrice?: unknown;
}

export class InlineStockDto {
  @IsDefined()
  @check('isInlineWholeQuantity', wholeQty)
  quantity!: unknown;

  /** The quantity the admin saw; the server refuses the save when the stored quantity is different (stale). */
  @IsDefined()
  @check('isInlineExpectedQuantity', expected)
  expectedQuantity!: unknown;

  /** One id per save click, reused on a retry: the same id can never write a second stock movement. */
  @IsString()
  @Matches(REQUEST_ID_PATTERN, { message: 'requestId must be 8-64 characters: letters, digits, "-" or "_"' })
  requestId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  note?: string;
}
