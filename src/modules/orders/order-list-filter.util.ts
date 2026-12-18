import { ORDER_STATUS_VALUES, PAYMENT_STATUS_VALUES } from './crud/order-crud.util';

/**
 * 12CD - turns the filter object a client sends with an export ("everything matching the filters I am looking at") into the typed
 * params of OrdersService.buildListWhere(): the same fields, with the same validation, that GET /orders accepts. Pure (no Nest /
 * Prisma), so it runs under plain `node --test`. It never invents a filter: a key it does not know is ignored, never widened.
 */
export class OrderListFilterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrderListFilterError';
  }
}

export interface OrderListFilterParams {
  search?: string;
  status?: string;
  paymentStatus?: string;
  paymentMethod?: string;
  source?: 'admin' | 'storefront' | 'imported';
  sourcePlatform?: string;
  platform?: string;
  sku?: string;
  dateFrom?: string;
  dateTo?: string;
}

export function parseOrderListFilter(f: Record<string, unknown> | null | undefined): OrderListFilterParams {
  const raw = f ?? {};
  const s = (k: string): string | undefined => {
    const v = raw[k];
    return typeof v === 'string' && v.trim() ? v.trim() : undefined;
  };
  const status = s('status');
  if (status && !(ORDER_STATUS_VALUES as readonly string[]).includes(status)) throw new OrderListFilterError('Invalid status');
  const paymentStatus = s('paymentStatus');
  if (paymentStatus && !(PAYMENT_STATUS_VALUES as readonly string[]).includes(paymentStatus)) throw new OrderListFilterError('Invalid paymentStatus');
  const source = s('source');
  return {
    search: s('search'),
    status,
    paymentStatus,
    paymentMethod: s('paymentMethod'),
    source: source === 'admin' || source === 'storefront' || source === 'imported' ? source : undefined,
    sourcePlatform: s('sourcePlatform'),
    platform: s('platform')?.slice(0, 80),
    sku: s('sku')?.slice(0, 100),
    dateFrom: s('dateFrom'),
    dateTo: s('dateTo'),
  };
}
