# Sourced by the docker-* scripts. If POSTGRES_PASSWORD is set, creates a 0600 .pgpass INSIDE the container
# (content sent through stdin, so the password is never a command-line argument or visible in `ps`) and exposes
# PGPASS_ARGS for `docker exec`. The file is removed on exit (success, failure, Ctrl-C).
# Without POSTGRES_PASSWORD the default postgres image's trust authentication for 127.0.0.1 is used.
PGPASS_ARGS=()
PGPASS_FILE=""
docker_auth_setup() {
  local c="$1" user="$2" port="${3:-5432}"
  [ -n "${POSTGRES_PASSWORD:-}" ] || return 0
  case "$POSTGRES_PASSWORD" in *$'\n'*|*$'\r'*) echo "ERROR: POSTGRES_PASSWORD contains a line break"; exit 1;; esac
  local esc="${POSTGRES_PASSWORD//\\/\\\\}"; esc="${esc//:/\\:}"
  local uesc="${user//\\/\\\\}"; uesc="${uesc//:/\\:}"
  PGPASS_FILE="$(printf '127.0.0.1:%s:*:%s:%s\n' "$port" "$uesc" "$esc" | docker exec -i "$c" sh -c 'umask 077; f=$(mktemp /tmp/bikubuy-pgpass.XXXXXX) && cat > "$f" && printf %s "$f"')"
  PGPASS_ARGS=(-e "PGPASSFILE=$PGPASS_FILE")
  _AUTH_CONTAINER="$c"
  trap docker_auth_cleanup EXIT
}
docker_auth_cleanup() {
  [ -z "$PGPASS_FILE" ] || docker exec "${_AUTH_CONTAINER}" rm -f "$PGPASS_FILE" >/dev/null 2>&1 || true
}
