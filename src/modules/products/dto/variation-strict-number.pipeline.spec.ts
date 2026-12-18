/**
 * MINI PHASE 00D-A, D3 - the REAL DTO pipeline for the strict variation number fields.
 *
 * Uses the real `class-transformer` (plainToInstance) and `class-validator` (validate) on the real `CreateProductDto` / `VariationDto`,
 * with the SAME options as the global ValidationPipe in src/main.ts:
 *   transform:  { enableImplicitConversion: true }
 *   validate:   { whitelist: true, forbidNonWhitelisted: true }
 * Both ways the admin / API can send variations are covered: a JSON STRING (multipart form field) and a real ARRAY (application/json).
 *
 * Run with the project's own runner:   npx jest --testPathPattern variation-strict-number.pipeline   (or `npm run test:d3-dto-pipeline`)
 *
 * STATUS WHEN THIS FILE WAS DELIVERED: written but NOT EXECUTED - BLOCKED in the verification sandbox (no node_modules: class-transformer,
 * class-validator, ts-jest, @prisma/client for the DiscountType enum, reflect-metadata are not installed and there is no network).
 * The pure-node companion src/common/utils/strict-number-input.test.mjs IS executed and covers the transform + validator functions;
 * it emulates, but does not prove, this pipeline.
 */
import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate, ValidationError } from 'class-validator';
import { CreateProductDto } from './create-products.dto';

const MAX = 9_999_999_999;
const WHOLE_FIELDS = ['price', 'purchasePrice', 'salePrice', 'finalPriceOverride'] as const;

type Flat = { path: string; constraints: string[] };
function flatten(errors: ValidationError[], prefix = ''): Flat[] {
  return errors.flatMap((e) => {
    const path = prefix ? `${prefix}.${e.property}` : e.property;
    const own = e.constraints ? [{ path, constraints: Object.keys(e.constraints) }] : [];
    return [...own, ...flatten(e.children ?? [], path)];
  });
}

/** Runs ONE variation through the real pipeline (as variations[0]) and returns the transformed variation + the errors on it. */
async function run(variation: Record<string, unknown>, as: 'json-string' | 'json-array') {
  const full = { price: 1000, stock: 5, ...variation };
  // `price` may be intentionally absent / invalid: only add the default when the caller did not mention the key at all
  const item = 'price' in variation ? { stock: 5, ...variation } : full;
  const body = { variations: as === 'json-string' ? JSON.stringify([item]) : [item] };
  const dto = plainToInstance(CreateProductDto, body, { enableImplicitConversion: true });
  const errors = flatten(await validate(dto, { whitelist: true, forbidNonWhitelisted: true }));
  return {
    variation: dto.variations?.[0] as unknown as Record<string, unknown> | undefined,
    errors: errors.filter((e) => e.path.startsWith('variations.0')),
  };
}
const errorOn = (errors: Flat[], field: string) => errors.some((e) => e.path === `variations.0.${field}`);

describe.each(['json-string', 'json-array'] as const)('VariationDto strict number pipeline (%s)', (as) => {
  it('converts valid plain numeric strings; 2.88 stays 2.88', async () => {
    const r = await run({ price: ' 4500 ', purchasePrice: '3000', salePrice: '4000', finalPriceOverride: '3900', discountType: 'PERCENTAGE', discountValue: '2.88' }, as);
    expect(r.errors).toEqual([]);
    expect(r.variation).toMatchObject({ price: 4500, purchasePrice: 3000, salePrice: 4000, finalPriceOverride: 3900, discountValue: 2.88 });
  });

  it('accepts 0 and the maximum whole price', async () => {
    for (const raw of [0, '0', MAX, String(MAX)]) {
      const r = await run({ price: raw, purchasePrice: raw, salePrice: raw, finalPriceOverride: raw }, as);
      expect(r.errors).toEqual([]);
      expect(r.variation).toMatchObject({ price: Number(raw), salePrice: Number(raw) });
    }
  });

  it.each(WHOLE_FIELDS)('%s rejects true/false/arrays/objects/0x10/1e3/+5/-5/malformed strings', async (field) => {
    for (const raw of [true, false, [], [7], {}, '0x10', '1e3', '+5', '-5', 'abc', '12abc', '1,000', MAX + 1]) {
      const r = await run({ [field]: raw }, as);
      expect({ field, raw, rejected: errorOn(r.errors, field) }).toEqual({ field, raw, rejected: true });
    }
  });

  it.each(WHOLE_FIELDS)('%s rejects decimals (never rounds them)', async (field) => {
    for (const raw of ['5.5', '12.50', '0.5', 5.5]) {
      const r = await run({ [field]: raw }, as);
      expect({ field, raw, rejected: errorOn(r.errors, field) }).toEqual({ field, raw, rejected: true });
    }
  });

  it('whitespace-only / empty price is rejected (required) and never becomes 0', async () => {
    for (const raw of ['', '   ', '\t']) {
      const r = await run({ price: raw }, as);
      expect(errorOn(r.errors, 'price')).toBe(true);
      expect(r.variation?.price).not.toBe(0);
    }
  });

  it.each(['purchasePrice', 'salePrice', 'finalPriceOverride', 'discountValue'])('blank optional %s is "not provided" - no error and never 0', async (field) => {
    for (const raw of ['', '   ', null]) {
      const r = await run({ [field]: raw }, as);
      expect(errorOn(r.errors, field)).toBe(false);
      expect(r.variation?.[field]).not.toBe(0);
    }
  });

  it('discountValue rejects negatives, booleans, arrays, objects, hex and exponent forms', async () => {
    for (const raw of ['-1', true, false, [], [7], {}, '0x10', '1e3', 'abc']) {
      const r = await run({ discountType: 'PERCENTAGE', discountValue: raw }, as);
      expect({ raw, rejected: errorOn(r.errors, 'discountValue') }).toEqual({ raw, rejected: true });
    }
  });
});
