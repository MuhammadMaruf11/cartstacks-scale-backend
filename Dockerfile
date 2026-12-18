# --- deps + build stage ---
FROM node:22-alpine3.24 AS builder
WORKDIR /app

COPY package*.json ./
COPY prisma ./prisma
RUN npm ci

COPY . .
RUN npx prisma generate
RUN npm run build

# One-shot disposable verification bootstrap: Prisma's configured seed runner (`ts-node`)
# is a development dependency, so this target intentionally reuses the full-dependency builder.
# The API continues to use the production-only runner stage below.
FROM builder AS verification-bootstrap
CMD ["sh", "-ec", "npx prisma migrate deploy && npx prisma db seed"]

# --- production stage ---
FROM node:22-alpine3.24 AS runner
WORKDIR /app

ENV NODE_ENV=production

# pg_dump / pg_restore / psql for backup and restore operations. Pin Alpine so the package repositories are stable.
# PostgreSQL 16 client tools are in Alpine 3.24's community repository; newer clients can be selected with
# PG_CLIENT_VERSION when needed. pg_dump requires a client at least as new as the server.
ARG PG_CLIENT_VERSION=16
RUN set -eu; \
    grep -Fq '/v3.24/community' /etc/apk/repositories || echo 'https://dl-cdn.alpinelinux.org/alpine/v3.24/community' >> /etc/apk/repositories; \
    apk add --no-cache "postgresql${PG_CLIENT_VERSION}-client"; \
    for tool in pg_dump pg_restore psql; do \
      version="$("$tool" --version)"; \
      printf '%s\n' "$version"; \
      major="$(printf '%s\n' "$version" | sed -E 's/.*\) ([0-9]+)(\..*)?$/\1/')"; \
      if [ "$major" != "$PG_CLIENT_VERSION" ] || [ "$major" -lt 16 ]; then \
        echo "$tool major version does not match PG_CLIENT_VERSION or is older than PostgreSQL 16" >&2; exit 1; \
      fi; \
    done

RUN mkdir -p /var/backups/bikubuy /app/uploads && chown -R node:node /var/backups /app/uploads && chmod 0750 /var/backups/bikubuy

COPY package*.json ./
COPY prisma ./prisma
RUN npm ci --omit=dev
RUN npx prisma generate

# NOTE (Pre-V1 stabilization): `prisma migrate deploy` used to run HERE, at IMAGE
# BUILD time, against a DATABASE_URL build-arg that was also baked into the
# image as an ENV. That applied schema migrations to whatever database the
# build-arg pointed at (before any backup) and stored its credentials in an
# image layer. Neither is needed: `prisma generate` above needs no database,
# and migrations still run when the container STARTS (entrypoint below) with the
# runtime DATABASE_URL. See docs/BACKUP_DISASTER_RECOVERY.md before any
# production deploy (take + verify a backup FIRST — the start-up migration is
# automatic).

COPY --from=builder /app/dist ./dist
# 12C-A-F2: Bengali-capable PDF fonts (assets/fonts) are read at run time
COPY --from=builder /app/assets ./assets
COPY docker/entrypoint.sh ./entrypoint.sh
RUN chmod 0555 ./entrypoint.sh

USER node

EXPOSE 4000

ENTRYPOINT ["/app/entrypoint.sh"]
