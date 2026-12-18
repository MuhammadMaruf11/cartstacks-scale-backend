#!/bin/sh
set -eu

load_secret_file() {
  secret_name="$1"
  secret_file="$2"
  if [ -z "$secret_file" ]; then
    return
  fi
  if [ ! -r "$secret_file" ]; then
    echo "$secret_name secret file is not readable" >&2
    exit 1
  fi
  secret_value="$(cat "$secret_file")"
  if [ -z "$secret_value" ]; then
    echo "$secret_name secret file is empty" >&2
    exit 1
  fi
  case "$secret_name" in
    DATABASE_URL) DATABASE_URL="$secret_value"; export DATABASE_URL; unset DATABASE_URL_FILE ;;
    JWT_ACCESS_SECRET) JWT_ACCESS_SECRET="$secret_value"; export JWT_ACCESS_SECRET; unset JWT_ACCESS_SECRET_FILE ;;
    JWT_REFRESH_SECRET) JWT_REFRESH_SECRET="$secret_value"; export JWT_REFRESH_SECRET; unset JWT_REFRESH_SECRET_FILE ;;
    RESTORE_TEST_ADMIN_URL) RESTORE_TEST_ADMIN_URL="$secret_value"; export RESTORE_TEST_ADMIN_URL ;;
  esac
  unset secret_value
}

load_secret_file DATABASE_URL "${DATABASE_URL_FILE:-}"
load_secret_file JWT_ACCESS_SECRET "${JWT_ACCESS_SECRET_FILE:-}"
load_secret_file JWT_REFRESH_SECRET "${JWT_REFRESH_SECRET_FILE:-}"
load_secret_file RESTORE_TEST_ADMIN_URL "${RESTORE_TEST_ADMIN_URL_FILE:-}"

if [ -z "${DATABASE_URL:-}" ]; then
  echo "DATABASE_URL or DATABASE_URL_FILE must be configured" >&2
  exit 1
fi

if [ "${NODE_ENV:-development}" = "production" ]; then
  echo 'Waiting for database...'
  sleep 3
  npx prisma migrate deploy
fi

exec node dist/src/main.js
