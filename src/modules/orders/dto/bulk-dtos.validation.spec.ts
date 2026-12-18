import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { BulkOrderStatusDto } from './bulk-order-status.dto';
import { BulkProductCategoryDto, BulkProductFlagsDto } from '../../products/dto/bulk-products.dto';

// DTO-level guarantees for the bulk endpoints (the global ValidationPipe applies
// exactly these rules: whitelist + forbidNonWhitelisted + transform).
const check = async (cls: any, body: unknown) =>
  validate(plainToInstance(cls, body), { whitelist: true, forbidNonWhitelisted: true });
const ids = (n: number) => Array.from({ length: n }, (_, i) => `id-${i}`);

describe('BulkOrderStatusDto', () => {
  it('accepts a normal request', async () => {
    expect((await check(BulkOrderStatusDto, { ids: ids(3), status: 'CONFIRMED' })).length).toBe(0);
  });
  it('rejects an empty selection', async () => {
    expect((await check(BulkOrderStatusDto, { ids: [], status: 'CONFIRMED' })).length).toBeGreaterThan(0);
  });
  it('enforces the 50-order batch limit', async () => {
    expect((await check(BulkOrderStatusDto, { ids: ids(50), status: 'SHIPPED' })).length).toBe(0);
    expect((await check(BulkOrderStatusDto, { ids: ids(51), status: 'SHIPPED' })).length).toBeGreaterThan(0);
  });
  it('accepts supported status requests for per-order transition checks, but rejects PENDING and unknown values', async () => {
    for (const status of ['CONFIRMED', 'PROCESSING', 'READY_TO_SHIP', 'SHIPPED', 'COMPLETED', 'CANCELLED', 'RETURNED', 'REFUNDED', 'FAILED_DELIVERY']) {
      expect((await check(BulkOrderStatusDto, { ids: ['a'], status })).length).toBe(0);
    }
    for (const status of ['PENDING', 'nonsense']) {
      expect((await check(BulkOrderStatusDto, { ids: ['a'], status })).length).toBeGreaterThan(0);
    }
    expect((await check(BulkOrderStatusDto, { ids: ['a'], status: 'CONFIRMED', paymentStatus: 'PAID' })).length).toBeGreaterThan(0);
  });
  it('rejects blank / non-string / oversized ids', async () => {
    expect((await check(BulkOrderStatusDto, { ids: [''], status: 'CONFIRMED' })).length).toBeGreaterThan(0);
    expect((await check(BulkOrderStatusDto, { ids: [123 as any], status: 'CONFIRMED' })).length).toBeGreaterThan(0);
    expect((await check(BulkOrderStatusDto, { ids: ['x'.repeat(65)], status: 'CONFIRMED' })).length).toBeGreaterThan(0);
  });
});

describe('BulkProductFlagsDto / BulkProductCategoryDto', () => {
  it('flags: accepts 100 ids, rejects 101 and empty', async () => {
    expect((await check(BulkProductFlagsDto, { ids: ids(100), flags: { isActive: false } })).length).toBe(0);
    expect((await check(BulkProductFlagsDto, { ids: ids(101), flags: { isActive: false } })).length).toBeGreaterThan(0);
    expect((await check(BulkProductFlagsDto, { ids: [], flags: { isActive: false } })).length).toBeGreaterThan(0);
  });
  it('flags: only boolean flag fields — prices, stock or arbitrary columns are rejected', async () => {
    expect((await check(BulkProductFlagsDto, { ids: ['a'], flags: { price: 1 } })).length).toBeGreaterThan(0);
    expect((await check(BulkProductFlagsDto, { ids: ['a'], flags: { isActive: 'yes' } })).length).toBeGreaterThan(0);
    expect((await check(BulkProductFlagsDto, { ids: ['a'], flags: { isActive: true }, stock: 5 })).length).toBeGreaterThan(0);
  });
  it('category: requires a categoryId', async () => {
    expect((await check(BulkProductCategoryDto, { ids: ['a'], categoryId: 'c1' })).length).toBe(0);
    expect((await check(BulkProductCategoryDto, { ids: ['a'] })).length).toBeGreaterThan(0);
    expect((await check(BulkProductCategoryDto, { ids: ['a'], categoryId: '' })).length).toBeGreaterThan(0);
  });
});
