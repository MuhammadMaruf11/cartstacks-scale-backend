-- PHASE 04: first-party visitor tracking. ADDITIVE ONLY: four new tables, their indexes and foreign keys (between the new
-- tables only), and one permission row with role grants. No existing table, column, constraint or row is altered or deleted.
-- Idempotent (safe to re-run). No IP address, raw user agent, full URL or form content is stored (see docs/04-visitor-tracking.md).
--
-- Permission: visitor_analytics.view is granted to Super Admin and Admin only (Staff do not get it by default). No endpoint
-- uses it yet; it exists so the Phase 05 dashboard can be protected without another migration.

CREATE TABLE IF NOT EXISTS "analytics_visitors" (
  "id" TEXT NOT NULL,
  "visitorKey" VARCHAR(64) NOT NULL,
  "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "sessionCount" INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT "analytics_visitors_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "analytics_visitors_visitorKey_key" ON "analytics_visitors"("visitorKey");
CREATE INDEX IF NOT EXISTS "analytics_visitors_lastSeenAt_idx" ON "analytics_visitors"("lastSeenAt");

CREATE TABLE IF NOT EXISTS "analytics_sessions" (
  "id" TEXT NOT NULL,
  "sessionKey" VARCHAR(64) NOT NULL,
  "visitorId" TEXT NOT NULL,
  "userId" TEXT,
  "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastActivityAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "durationSeconds" INTEGER NOT NULL DEFAULT 0,
  "pageViewCount" INTEGER NOT NULL DEFAULT 0,
  "eventCount" INTEGER NOT NULL DEFAULT 0,
  "isNewVisitor" BOOLEAN NOT NULL DEFAULT true,
  "landingPath" VARCHAR(512),
  "exitPath" VARCHAR(512),
  "referrerUrl" VARCHAR(512),
  "referrerDomain" VARCHAR(255),
  "channel" VARCHAR(16) NOT NULL,
  "utmSource" VARCHAR(100),
  "utmMedium" VARCHAR(100),
  "utmCampaign" VARCHAR(100),
  "utmTerm" VARCHAR(100),
  "utmContent" VARCHAR(100),
  "deviceType" VARCHAR(16) NOT NULL,
  "browser" VARCHAR(32) NOT NULL,
  "os" VARCHAR(32) NOT NULL,
  "screenWidth" INTEGER,
  "screenHeight" INTEGER,
  "country" VARCHAR(2),
  "consentBasis" VARCHAR(16) NOT NULL,
  CONSTRAINT "analytics_sessions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "analytics_sessions_sessionKey_key" ON "analytics_sessions"("sessionKey");
CREATE INDEX IF NOT EXISTS "analytics_sessions_startedAt_idx" ON "analytics_sessions"("startedAt");
CREATE INDEX IF NOT EXISTS "analytics_sessions_visitorId_startedAt_idx" ON "analytics_sessions"("visitorId", "startedAt");
CREATE INDEX IF NOT EXISTS "analytics_sessions_channel_startedAt_idx" ON "analytics_sessions"("channel", "startedAt");
CREATE INDEX IF NOT EXISTS "analytics_sessions_referrerDomain_startedAt_idx" ON "analytics_sessions"("referrerDomain", "startedAt");
CREATE INDEX IF NOT EXISTS "analytics_sessions_utmCampaign_startedAt_idx" ON "analytics_sessions"("utmCampaign", "startedAt");
CREATE INDEX IF NOT EXISTS "analytics_sessions_landingPath_startedAt_idx" ON "analytics_sessions"("landingPath", "startedAt");
CREATE INDEX IF NOT EXISTS "analytics_sessions_userId_idx" ON "analytics_sessions"("userId");

CREATE TABLE IF NOT EXISTS "analytics_page_views" (
  "id" TEXT NOT NULL,
  "sessionId" TEXT NOT NULL,
  "clientViewId" VARCHAR(64) NOT NULL,
  "sequence" INTEGER NOT NULL,
  "path" VARCHAR(512) NOT NULL,
  "url" VARCHAR(1024) NOT NULL,
  "title" VARCHAR(300),
  "referrerPath" VARCHAR(512),
  "viewedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "durationMs" INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT "analytics_page_views_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "analytics_page_views_sessionId_clientViewId_key" ON "analytics_page_views"("sessionId", "clientViewId");
CREATE INDEX IF NOT EXISTS "analytics_page_views_sessionId_sequence_idx" ON "analytics_page_views"("sessionId", "sequence");
CREATE INDEX IF NOT EXISTS "analytics_page_views_path_viewedAt_idx" ON "analytics_page_views"("path", "viewedAt");
CREATE INDEX IF NOT EXISTS "analytics_page_views_viewedAt_idx" ON "analytics_page_views"("viewedAt");

CREATE TABLE IF NOT EXISTS "analytics_events" (
  "id" TEXT NOT NULL,
  "sessionId" TEXT NOT NULL,
  "clientEventId" VARCHAR(64) NOT NULL,
  "type" VARCHAR(32) NOT NULL,
  "path" VARCHAR(512),
  "properties" JSONB,
  "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "analytics_events_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "analytics_events_sessionId_clientEventId_key" ON "analytics_events"("sessionId", "clientEventId");
CREATE INDEX IF NOT EXISTS "analytics_events_type_occurredAt_idx" ON "analytics_events"("type", "occurredAt");
CREATE INDEX IF NOT EXISTS "analytics_events_sessionId_occurredAt_idx" ON "analytics_events"("sessionId", "occurredAt");
CREATE INDEX IF NOT EXISTS "analytics_events_occurredAt_idx" ON "analytics_events"("occurredAt");

DO $$ BEGIN
  ALTER TABLE "analytics_sessions" ADD CONSTRAINT "analytics_sessions_visitorId_fkey"
    FOREIGN KEY ("visitorId") REFERENCES "analytics_visitors"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE "analytics_page_views" ADD CONSTRAINT "analytics_page_views_sessionId_fkey"
    FOREIGN KEY ("sessionId") REFERENCES "analytics_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE "analytics_events" ADD CONSTRAINT "analytics_events_sessionId_fkey"
    FOREIGN KEY ("sessionId") REFERENCES "analytics_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

INSERT INTO "rbac_permissions" ("id", "key", "module", "resource", "action", "description", "isActive", "createdAt", "updatedAt")
VALUES
  (gen_random_uuid()::text, 'visitor_analytics.view', 'Visitor Analytics', 'visitor_analytics', 'view', 'View first-party visitor analytics (sessions, page views, traffic sources, devices, storefront events). Aggregated, contains no e-mail, name, phone or IP address. Not granted to Staff by default', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "rbac_role_permissions" ("id", "roleId", "permissionId", "createdAt")
SELECT gen_random_uuid()::text, r."id", p."id", CURRENT_TIMESTAMP
FROM "rbac_roles" r
JOIN "rbac_permissions" p ON p."key" = 'visitor_analytics.view'
WHERE r."slug" IN ('super-admin', 'admin')
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
