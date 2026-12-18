import { readSmtpEnv } from './smtp.config';
import { durationMs } from '../common/auth/auth-cookie';

export default () => ({
  env: process.env.NODE_ENV || 'development',
  port: parseInt(process.env.PORT || '4000', 10),

  database: {
    url: process.env.DATABASE_URL,
  },

  redis: {
    url: process.env.REDIS_URL || '', // optional: empty => Redis disabled
  },

  jwt: {
    accessSecret: process.env.JWT_ACCESS_SECRET,
    accessExpiresIn: process.env.JWT_ACCESS_EXPIRES_IN || '15m',
    refreshSecret: process.env.JWT_REFRESH_SECRET,
    refreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN || '7d',
  },

  auth: {
    // The shipped frontend uses HttpOnly cookies only. Legacy token transport
    // remains an explicit migration override, never the development default.
    cookieMode: process.env.AUTH_COOKIE_MODE || 'cookie',
    cookieSecure: process.env.NODE_ENV === 'production' || process.env.AUTH_COOKIE_SECURE === 'true',
    cookieSameSite: process.env.AUTH_COOKIE_SAME_SITE || 'lax',
    cookieDomain: process.env.AUTH_COOKIE_DOMAIN || undefined,
    accessCookieMaxAgeMs: durationMs(process.env.JWT_ACCESS_EXPIRES_IN || '15m'),
    refreshCookieMaxAgeMs: durationMs(process.env.JWT_REFRESH_EXPIRES_IN || '7d'),
  },

  // Public URL of the storefront (used in emails, e.g. password reset links).
  // Falls back to the first CORS origin so existing deployments keep working.
  webAppUrl: (
    process.env.WEB_APP_URL ||
    (process.env.CORS_ORIGINS || 'http://localhost:3000').split(',')[0] ||
    'http://localhost:3000'
  )
    .trim()
    .replace(/\/+$/, ''),

  cors: {
    // P6: trim + drop empties so "https://a.com, https://b.com" (a very
    // common way to write the list) and a trailing comma both work — an
    // untrimmed " https://b.com" never matches the browser's Origin header.
    origin: (process.env.CORS_ORIGINS || 'http://localhost:3000')
      .split(',')
      .map((o) => o.trim().replace(/\/+$/, ''))
      .filter(Boolean),
  },

  throttle: {
    ttl: parseInt(process.env.THROTTLE_TTL || '60', 10),
    limit: parseInt(process.env.THROTTLE_LIMIT || '100', 10),
  },

  paymentGateways: {
    sslcommerz: {
      storeId: process.env.SSLCOMMERZ_STORE_ID,
      storePassword: process.env.SSLCOMMERZ_STORE_PASSWORD,
      sandbox: process.env.SSLCOMMERZ_SANDBOX === 'true',
    },
    bkash: {
      appKey: process.env.BKASH_APP_KEY,
      appSecret: process.env.BKASH_APP_SECRET,
      username: process.env.BKASH_USERNAME,
      password: process.env.BKASH_PASSWORD,
      sandbox: process.env.BKASH_SANDBOX === 'true',
    },
  },

  media: {
    // 'cloudinary' (recommended) or 'local' — local is only useful for quick dev testing
    provider: process.env.MEDIA_PROVIDER || 'cloudinary',
    uploadDir: process.env.UPLOAD_DIR || './uploads',
    publicBaseUrl:
      process.env.PUBLIC_BASE_URL || 'http://localhost:4000/uploads',
    maxFileSizeMb: parseInt(process.env.MEDIA_MAX_FILE_SIZE_MB || '5', 10),
  },

  cloudinary: {
    cloudName: process.env.CLOUDINARY_CLOUD_NAME,
    apiKey: process.env.CLOUDINARY_API_KEY,
    apiSecret: process.env.CLOUDINARY_API_SECRET,
    // top-level folder prefix in your Cloudinary account, e.g. "bikubuy-prod"
    baseFolder: process.env.CLOUDINARY_BASE_FOLDER || 'ecommerce',
    // Folders (public-id prefixes) the Media Center may browse, replace and
    // delete in. Defaults to the base folder plus the two legacy locations
    // older upload flows wrote to ('ecommerce/...' for products & size charts,
    // 'categories/...'). Override with a comma-separated list if needed.
    // The Media Center never touches assets outside these prefixes.
    mediaPrefixes: Array.from(
      new Set(
        (
          process.env.CLOUDINARY_MEDIA_PREFIXES ||
          `${process.env.CLOUDINARY_BASE_FOLDER || 'ecommerce'},ecommerce,categories`
        )
          .split(',')
          .map((x) => x.trim().replace(/^\/+|\/+$/g, ''))
          .filter(Boolean),
      ),
    ),
  },

  // SMTP_* parsing lives in smtp.config.ts (shared with the newsletter diagnostics).
  smtp: readSmtpEnv(process.env),
});
