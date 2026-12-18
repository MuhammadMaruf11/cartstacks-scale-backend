import { roundMoney } from '../../common/utils/money.util';

// Customer-paid platform fee, charged ONCE per storefront order (never per
// item). The amount is read from the admin-editable `platform_fee` site
// setting at order time and then SNAPSHOTTED onto Order.platformFee, so a
// later change to the setting never alters historical orders.
//
// Setting value shape (all fields optional):
//   { "enabled": true, "amount": 5 }
// - key missing / value not an object  -> DEFAULT_PLATFORM_FEE (V1: ৳5)
// - enabled === false                  -> 0 (fee switched off)
// - amount a finite number >= 0        -> that amount (0 also switches it off)
// - amount invalid (NaN, negative, ...) -> DEFAULT_PLATFORM_FEE, never a
//   negative charge and never NaN in an order total.

export const PLATFORM_FEE_SETTING_KEY = 'platform_fee';
export const DEFAULT_PLATFORM_FEE = 5;

export function resolvePlatformFee(settingValue: unknown): number {
  if (settingValue === null || typeof settingValue !== 'object' || Array.isArray(settingValue)) {
    return DEFAULT_PLATFORM_FEE;
  }
  const cfg = settingValue as { enabled?: unknown; amount?: unknown };
  if (cfg.enabled === false) return 0;
  if (cfg.amount === undefined || cfg.amount === null || cfg.amount === '') {
    return DEFAULT_PLATFORM_FEE;
  }
  const amount = Number(cfg.amount);
  if (!Number.isFinite(amount) || amount < 0) return DEFAULT_PLATFORM_FEE;
  return roundMoney(amount);
}
