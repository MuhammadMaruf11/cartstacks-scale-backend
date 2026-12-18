import {
  isSafeToFallBack,
  type DeliveryResult,
  type EmailMessage,
  type EmailProviderAdapter,
} from './email-provider';

export interface ProviderHealth {
  id: string;
  configured: boolean;
  problems: string[];
  /** HEALTHY | DEGRADED (recent provider-level failures, temporarily skipped when a fallback exists) | NOT_CONFIGURED */
  state: 'HEALTHY' | 'DEGRADED' | 'NOT_CONFIGURED';
  consecutiveFailures: number;
  lastCode?: string;
  lastFailureAt?: string;
}

interface Tracker {
  failures: number;
  lastCode?: string;
  lastFailureAt?: number;
  skipUntil: number;
}

const DEGRADE_AFTER = 3;
const COOLDOWN_MS = 60_000;

/**
 * Chooses the provider and applies the fallback rule. Process-local state here is only an optimisation (skip a
 * provider that just failed repeatedly); correctness never depends on it, because every message's fate is decided
 * by the DeliveryResult of the provider that handled it.
 *
 * Fallback rule (the only one): after a provider returns a result for which `isSafeToFallBack` is true
 * (authentication refused, or temporary + provably not accepted) AND fallback is explicitly enabled, the next
 * configured provider may try. PERMANENT (bad recipient) never falls back and UNKNOWN never falls back, because
 * the first provider may already have accepted the message.
 */
export class EmailDeliveryOrchestrator {
  private readonly track = new Map<string, Tracker>();

  constructor(
    private readonly providers: EmailProviderAdapter[],
    private readonly fallbackEnabled: boolean,
    private readonly now: () => number = Date.now,
  ) {}

  isConfigured(): boolean {
    return this.providers.some((p) => p.isConfigured());
  }

  list(): EmailProviderAdapter[] {
    return this.providers;
  }

  private t(id: string): Tracker {
    let v = this.track.get(id);
    if (!v) this.track.set(id, (v = { failures: 0, skipUntil: 0 }));
    return v;
  }

  private record(r: DeliveryResult) {
    const t = this.t(r.provider);
    // provider-level problems only (credentials / cannot connect); a bad recipient says nothing about the provider
    const providerLevel =
      r.outcome === 'AUTH' || (r.outcome === 'TEMPORARY' && r.notAccepted && !/^SMTP_4/.test(r.code ?? ''));
    if (r.outcome === 'ACCEPTED' || r.outcome === 'PERMANENT') {
      t.failures = 0;
      t.skipUntil = 0;
    } else if (providerLevel) {
      t.failures += 1;
      t.lastCode = r.code;
      t.lastFailureAt = this.now();
      if (t.failures >= DEGRADE_AFTER) t.skipUntil = this.now() + COOLDOWN_MS;
    }
  }

  health(): ProviderHealth[] {
    return this.providers.map((p) => {
      const t = this.t(p.id);
      const configured = p.isConfigured();
      return {
        id: p.id,
        configured,
        problems: p.configProblems(),
        state: !configured
          ? 'NOT_CONFIGURED'
          : t.skipUntil > this.now()
            ? 'DEGRADED'
            : 'HEALTHY',
        consecutiveFailures: t.failures,
        lastCode: t.lastCode,
        lastFailureAt: t.lastFailureAt
          ? new Date(t.lastFailureAt).toISOString()
          : undefined,
      };
    });
  }

  async send(msg: EmailMessage): Promise<DeliveryResult> {
    const usable = this.providers.filter((p) => p.isConfigured());
    if (usable.length === 0)
      return {
        provider: 'none',
        outcome: 'TEMPORARY',
        notAccepted: true,
        code: 'NOT_CONFIGURED',
        message: 'No email provider is configured',
      };
    // skip a provider in cooldown only when another one could take over; the last candidate is always tried
    const candidates = this.fallbackEnabled ? usable : usable.slice(0, 1);
    let last: DeliveryResult | undefined;
    for (let i = 0; i < candidates.length; i++) {
      const p = candidates[i];
      const isLast = i === candidates.length - 1;
      if (!isLast && this.t(p.id).skipUntil > this.now()) continue;
      const r = await p.send(msg);
      this.record(r);
      if (r.outcome === 'ACCEPTED') return r;
      last = r;
      if (!this.fallbackEnabled || !isSafeToFallBack(r)) return r;
    }
    return last as DeliveryResult;
  }

  async verifyAll(): Promise<Array<{ id: string; ok: boolean; code?: string }>> {
    return Promise.all(
      this.providers.map(async (p) => ({ id: p.id, ...(await p.verify()) })),
    );
  }

  close() {
    this.providers.forEach((p) => p.close());
  }
}
