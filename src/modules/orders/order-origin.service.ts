import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import {
  getClientIp,
  isPublicIp,
  maskIp,
} from '../../common/utils/client-ip.util';

export interface OrderOrigin {
  originIpMasked: string | null;
  originCountry: string | null;
  originRegion: string | null;
  originCity: string | null;
  originGeoSource: 'header' | 'lookup' | null;
  originGeoAt: Date | null;
}

const clip = (v: unknown, n = 80): string | null => {
  if (typeof v !== 'string') return null;
  const t = v.trim().slice(0, n);
  return t && t.toLowerCase() !== 'unknown' && t !== 'XX' && t !== 'T1'
    ? t
    : null;
};

// Approximate "where was the customer when ordering" information. Everything here is
// best-effort and can NEVER fail or slow an order:
//  - fromRequest() is synchronous and cheap: masked IP, plus country/region/city ONLY when the
//    operator declared that a CDN supplies trusted geo headers (GEO_HEADERS=cloudflare).
//  - lookupLater() is optional and runs after the order exists: only when GEOIP_LOOKUP_URL
//    points at an operator-chosen service (ideally self-hosted, so customer IPs are not sent
//    to a third party by default). {ip} in the URL is replaced; expects JSON with
//    country / region / city style fields. Time-boxed to 1.5 s; errors are swallowed.
@Injectable()
export class OrderOriginService {
  private readonly logger = new Logger(OrderOriginService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
  ) {}

  fromRequest(req: {
    ip?: string;
    socket?: { remoteAddress?: string };
    headers?: Record<string, unknown>;
  }): {
    origin: OrderOrigin;
    rawIp: string | null;
  } {
    const rawIp = getClientIp(req);
    const origin: OrderOrigin = {
      originIpMasked: rawIp ? maskIp(rawIp) : null,
      originCountry: null,
      originRegion: null,
      originCity: null,
      originGeoSource: null,
      originGeoAt: null,
    };
    // Trusted only when explicitly enabled: these headers are spoofable if no CDN sets them.
    if (
      (this.config.get<string>('GEO_HEADERS') ?? process.env.GEO_HEADERS) ===
      'cloudflare'
    ) {
      const h = req.headers ?? {};
      origin.originCountry = clip(h['cf-ipcountry'], 2);
      origin.originRegion = clip(h['cf-region'] ?? h['cf-region-code']);
      origin.originCity = clip(h['cf-ipcity']);
      if (origin.originCountry || origin.originRegion || origin.originCity) {
        origin.originGeoSource = 'header';
        origin.originGeoAt = new Date();
      }
    }
    return { origin, rawIp };
  }

  /** Fire-and-forget after the order is committed. Never throws. */
  lookupLater(
    orderId: string,
    rawIp: string | null,
    alreadyResolved: boolean,
  ): void {
    const url =
      this.config.get<string>('GEOIP_LOOKUP_URL') ??
      process.env.GEOIP_LOOKUP_URL;
    if (!url || !rawIp || alreadyResolved || !isPublicIp(rawIp)) return;
    void (async () => {
      try {
        const res = await fetch(
          url.replace('{ip}', encodeURIComponent(rawIp)),
          {
            signal: AbortSignal.timeout(1500),
            headers: { Accept: 'application/json' },
          },
        );
        if (!res.ok) return;
        const j = (await res.json()) as Record<string, unknown>;
        const country = clip(j.country_code ?? j.countryCode ?? j.country, 60);
        const region = clip(
          j.region ?? j.regionName ?? j.region_name ?? j.state,
        );
        const city = clip(j.city);
        if (!country && !region && !city) return;
        await this.prisma.order.update({
          where: { id: orderId },
          data: {
            originCountry: country,
            originRegion: region,
            originCity: city,
            originGeoSource: 'lookup',
            originGeoAt: new Date(),
          },
        });
      } catch (err) {
        this.logger.debug(
          `Origin lookup skipped: ${err instanceof Error ? err.message : err}`,
        );
      }
    })();
  }
}
