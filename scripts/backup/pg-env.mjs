#!/usr/bin/env node
// Prints shell `export` lines (PG* variables) for a postgres:// URL so passwords never appear on a command line.
//   eval "$(node scripts/backup/pg-env.mjs "$DATABASE_URL")"
// Neon: the pooled (-pooler) host is replaced by the direct host and sslmode=require is enforced.
const raw = process.argv[2];
if (!raw) { console.error('usage: pg-env.mjs <postgres-url>'); process.exit(2); }
let u;
try { u = new URL(raw); } catch { console.error('invalid connection URL'); process.exit(2); }
const q = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;
const neon = /\.neon\.tech$/i.test(u.hostname);
const host = neon ? u.hostname.replace(/-pooler(?=\.)/i, '') : u.hostname;
const out = {
  PGHOST: host,
  PGPORT: u.port || '5432',
  PGUSER: decodeURIComponent(u.username),
  PGPASSWORD: decodeURIComponent(u.password),
  PGDATABASE: decodeURIComponent(u.pathname.replace(/^\//, '')),
  PGCONNECT_TIMEOUT: u.searchParams.get('connect_timeout') || '30',
};
const ssl = u.searchParams.get('sslmode');
if (ssl && /^(disable|allow|prefer|require|verify-ca|verify-full)$/.test(ssl)) out.PGSSLMODE = ssl; else if (neon) out.PGSSLMODE = 'require';
const cb = u.searchParams.get('channel_binding');
if (cb && /^(disable|prefer|require)$/.test(cb)) out.PGCHANNELBINDING = cb;
for (const [k, v] of Object.entries(out)) console.log(`export ${k}=${q(v)}`);
if (neon && /-pooler(\.|$)/i.test(u.hostname)) console.error('note: Neon pooled host replaced by the direct host for pg_dump');
