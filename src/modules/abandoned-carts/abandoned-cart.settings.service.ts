import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  ABANDONED_CART_SETTINGS_KEY,
  AbandonedCartSettings,
  normalizeSettings,
  validateSettingsInput,
} from './abandoned-cart.settings';

const CACHE_MS = 15_000;

// Reads/writes the existing SiteSetting key-value table (no parallel settings store). The value is always passed
// through normalizeSettings() on read, so the scheduler can never see an out-of-range number. A tiny in-process cache
// keeps the scheduler tick from hitting the database for settings every few seconds.
@Injectable()
export class AbandonedCartSettingsService {
  private cached: { at: number; value: AbandonedCartSettings } | null = null;

  constructor(private readonly prisma: PrismaService) {}

  async get(): Promise<AbandonedCartSettings> {
    if (this.cached && Date.now() - this.cached.at < CACHE_MS) return this.cached.value;
    const row = await this.prisma.siteSetting.findUnique({ where: { key: ABANDONED_CART_SETTINGS_KEY } });
    const value = normalizeSettings(row?.value);
    this.cached = { at: Date.now(), value };
    return value;
  }

  /** Strict validation; returns the errors instead of saving when anything is invalid. */
  async update(raw: unknown): Promise<{ ok: boolean; errors: string[]; value: AbandonedCartSettings }> {
    const current = await this.get();
    const result = validateSettingsInput(raw, current);
    if (!result.ok) return result;
    await this.prisma.siteSetting.upsert({
      where: { key: ABANDONED_CART_SETTINGS_KEY },
      update: { value: result.value as unknown as Prisma.InputJsonValue },
      create: { key: ABANDONED_CART_SETTINGS_KEY, value: result.value as unknown as Prisma.InputJsonValue },
    });
    this.cached = { at: Date.now(), value: result.value };
    return result;
  }
}
