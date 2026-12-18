#!/usr/bin/env bash
# Backup of the LOCAL Docker PostgreSQL (docker-compose service "postgres", container ecommerce_postgres).
# pg_dump runs INSIDE the container, so client and server versions always match and nothing is needed on the host
# PATH. The archive is verified before it gets its final name. Credentials: if POSTGRES_PASSWORD is exported it is
# handed over through a temporary 0600 .pgpass inside the container (never as an argument, removed on exit);
# otherwise the default image's trust authentication for 127.0.0.1 applies.
#   scripts/backup/docker-backup.sh [output-dir]
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=_docker-auth.sh
. "$HERE/_docker-auth.sh"
CONTAINER="${BACKUP_DOCKER_CONTAINER:-ecommerce_postgres}"
PGUSER_="${POSTGRES_USER:-postgres}"
PGDB_="${POSTGRES_DB:-ecommerce}"
OUT="${1:-${BACKUP_DIR:-./backups}}"
STAMP="$(date -u +%Y-%m-%dT%H-%M-%SZ)"
FILE="$OUT/bikubuy-manual-$STAMP.dump"
mkdir -p "$OUT"; chmod 700 "$OUT"

command -v docker >/dev/null || { echo "ERROR: docker is not on PATH"; exit 1; }
[ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null)" = "true" ] || { echo "ERROR: container '$CONTAINER' is not running (docker ps)"; exit 1; }
docker_auth_setup "$CONTAINER" "$PGUSER_" "${BACKUP_DOCKER_PG_PORT:-5432}"
echo "Client : $(docker exec "$CONTAINER" pg_dump --version)"
echo "Server : $(docker exec ${PGPASS_ARGS[@]+"${PGPASS_ARGS[@]}"} "$CONTAINER" psql -w -h 127.0.0.1 -p "${BACKUP_DOCKER_PG_PORT:-5432}" -U "$PGUSER_" -d "$PGDB_" -At -c 'show server_version')"

trap 'rm -f "$FILE.partial"' ERR
docker exec -i ${PGPASS_ARGS[@]+"${PGPASS_ARGS[@]}"} "$CONTAINER" pg_dump --format=custom --no-owner --no-acl -w -h 127.0.0.1 -p "${BACKUP_DOCKER_PG_PORT:-5432}" -U "$PGUSER_" -d "$PGDB_" > "$FILE.partial"
SIZE=$(wc -c < "$FILE.partial" | tr -d ' ')
[ "$SIZE" -ge 1024 ] || { echo "ERROR: backup is suspiciously small ($SIZE bytes)"; exit 1; }
TOC="$(docker exec -i "$CONTAINER" pg_restore --list < "$FILE.partial")"
for t in orders users products; do
  grep -Eq "TABLE DATA[[:space:]]+[^[:space:]]+[[:space:]]+$t([[:space:]]|$)" <<<"$TOC" || { echo "ERROR: archive has no data entry for table '$t'"; exit 1; }
done
mv "$FILE.partial" "$FILE"; chmod 600 "$FILE"
( cd "$OUT" && { sha256sum "$(basename "$FILE")" 2>/dev/null || shasum -a 256 "$(basename "$FILE")"; } > "$(basename "$FILE").sha256" )
echo "OK: $FILE ($SIZE bytes) verified with pg_restore --list"
