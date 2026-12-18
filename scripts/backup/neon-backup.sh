#!/usr/bin/env bash
# Backup of a Neon (or any remote) PostgreSQL via its connection string.
#   NEON_DATABASE_URL='postgresql://user:pass@ep-xxx.region.aws.neon.tech/db?sslmode=require' \
#     scripts/backup/neon-backup.sh [output-dir]
# * Uses the DIRECT host (the -pooler host is replaced automatically) and TLS.
# * Uses a host pg_dump when its major version >= the server's; otherwise runs the matching postgres:<N>-alpine image.
# * The password is passed through PG* environment variables only (never on a command line, never printed).
set -euo pipefail
: "${NEON_DATABASE_URL:?Set NEON_DATABASE_URL to the Neon connection string}"
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="${1:-${BACKUP_DIR:-./backups}}"
STAMP="$(date -u +%Y-%m-%dT%H-%M-%SZ)"
FILE="$OUT/bikubuy-manual-$STAMP.dump"
mkdir -p "$OUT"; chmod 700 "$OUT"
eval "$(node "$HERE/pg-env.mjs" "$NEON_DATABASE_URL")"
export PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE PGCONNECT_TIMEOUT PGSSLMODE
[ -n "${PGCHANNELBINDING:-}" ] && export PGCHANNELBINDING

PGENVS=(-e PGHOST -e PGPORT -e PGUSER -e PGPASSWORD -e PGDATABASE -e PGCONNECT_TIMEOUT -e PGSSLMODE)
[ -n "${PGCHANNELBINDING:-}" ] && PGENVS+=(-e PGCHANNELBINDING)

pgdump() { if [ "$USE_DOCKER" = 1 ]; then docker run --rm -i "${PGENVS[@]}" "postgres:${SERVER_MAJOR}-alpine" pg_dump "$@"; else pg_dump "$@"; fi; }
pgrestore_list() { if [ "$USE_DOCKER" = 1 ]; then docker run --rm -i "postgres:${SERVER_MAJOR}-alpine" pg_restore --list; else pg_restore --list; fi; }

# server major version, asked through a tiny connection (psql from the host or the docker image)
if command -v psql >/dev/null; then SERVER_NUM="$(psql -X -At -c 'show server_version_num')"
else SERVER_NUM="$(docker run --rm "${PGENVS[@]}" postgres:17-alpine psql -X -At -c 'show server_version_num')"; fi
SERVER_MAJOR=$(( SERVER_NUM / 10000 ))
USE_DOCKER=0
if command -v pg_dump >/dev/null; then
  CLIENT_MAJOR="$(pg_dump --version | sed -E 's/.* ([0-9]+)(\.[0-9]+)?.*/\1/')"
  [ "$CLIENT_MAJOR" -ge "$SERVER_MAJOR" ] || { echo "Host pg_dump $CLIENT_MAJOR < server $SERVER_MAJOR: using docker image postgres:$SERVER_MAJOR-alpine"; USE_DOCKER=1; }
else USE_DOCKER=1; fi
[ "$USE_DOCKER" = 0 ] || command -v docker >/dev/null || { echo "ERROR: need a PostgreSQL $SERVER_MAJOR+ client (pg_dump) or Docker"; exit 1; }
echo "Server major: $SERVER_MAJOR   dump tool: $([ "$USE_DOCKER" = 1 ] && echo "docker postgres:$SERVER_MAJOR-alpine" || echo "host pg_dump")"

trap 'rm -f "$FILE.partial"' ERR
pgdump --format=custom --no-owner --no-acl > "$FILE.partial"
SIZE=$(wc -c < "$FILE.partial" | tr -d ' ')
[ "$SIZE" -ge 1024 ] || { echo "ERROR: backup is suspiciously small ($SIZE bytes)"; exit 1; }
TOC="$(pgrestore_list < "$FILE.partial")"
for t in orders users products; do
  grep -Eq "TABLE DATA[[:space:]]+[^[:space:]]+[[:space:]]+$t([[:space:]]|$)" <<<"$TOC" || { echo "ERROR: archive has no data entry for table '$t'"; exit 1; }
done
mv "$FILE.partial" "$FILE"; chmod 600 "$FILE"
( cd "$OUT" && { sha256sum "$(basename "$FILE")" 2>/dev/null || shasum -a 256 "$(basename "$FILE")"; } > "$(basename "$FILE").sha256" )
echo "OK: $FILE ($SIZE bytes) verified with pg_restore --list"
