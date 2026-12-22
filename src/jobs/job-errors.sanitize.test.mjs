// V1.1.0 Task 05 review fix - sanitizeJobError coverage + a guard over every queue-related log path.
//   node --import ./scripts/lib/register-ts-resolver.mjs --test src/jobs/job-errors.sanitize.test.mjs
// [EXECUTED] against the real src/jobs/job-errors.ts (pure; no Nest needed).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sanitizeJobError as s, isSensitiveKeyName } from './job-errors.ts';

const gone = (out, ...secrets) => secrets.forEach((x) => assert.equal(out.includes(x), false, `leaked ${x} in: ${out}`));

test('SMTP / connection strings: credentials masked, scheme + host + port kept', () => {
  const o = s('Invalid login for smtp://mailer:S3cr3t%40x@smtp.example.com:587 (535)');
  gone(o, 'S3cr3t', 'mailer:'); assert.match(o, /smtp:\/\/\*\*\*@smtp\.example\.com:587/);
  const o2 = s('connect failed postgres://app:pw0rd@db.internal:5432/shop'); gone(o2, 'pw0rd'); assert.match(o2, /db\.internal:5432\/shop/);
  const o3 = s('https://ghp_abcdefghijklmnopqrstuvwxyz0123@github.com/org/repo'); gone(o3, 'ghp_abc'); assert.match(o3, /github\.com/);
  assert.equal(s('redis://default:abc123@host:6379 timed out'), 'redis://*** timed out'); // pre-existing behaviour kept
});
test('Bearer / Basic / Authorization values (header, key=value, bare)', () => {
  assert.equal(s('Authorization: Bearer abcDEF123.xyz failed'), 'Authorization: Bearer *** failed');
  assert.equal(s('authorization=Basic dXNlcjpwYXNz'), 'authorization=Basic ***');
  assert.equal(s('Proxy-Authorization: Basic dXNlcjpwYXNz'), 'Proxy-Authorization: Basic ***');
  assert.equal(s('Bearer abcdef123456 rejected'), 'Bearer *** rejected');
  assert.equal(s('got Basic dXNlcjpwYXNz from client'), 'got Basic *** from client');
  assert.equal(s('Authorization: sk-abcdef123456'), 'Authorization: ***');
  gone(s('{"authorization":"Bearer zzz999.yyy"}'), 'zzz999');
});
test('JSON-style and quoted credential fields', () => {
  assert.equal(s('{"client_secret":"abc123","ok":1}'), '{"client_secret":"***","ok":1}');
  assert.equal(s("{'apiKey': 'sk-1','x':2}"), "{'apiKey': '***','x':2}");
  assert.equal(s('{"password": "p w d with spaces", "user": "bob"}'), '{"password": "***", "user": "bob"}');
  assert.equal(s('{"nested":{"signingKey":"k\\"q"},"a":1}'), '{"nested":{"signingKey":"***"},"a":1}');
  assert.equal(s('signingKey: "zzz"'), 'signingKey: "***"');
});
test('snake_case, camelCase, kebab-case, concatenated and prefixed/suffixed names', () => {
  const secretNames = ['client_secret', 'clientSecret', 'client-secret', 'secretKey', 'secret_key', 'secret-key', 'SECRET_ACCESS_KEY', 'password_confirmation', 'passwordConfirmation', 'password', 'PASSWORD', 'smtpPassword', 'db_passwd', 'pwd', 'passphrase',
    'signingKey', 'signing_key', 'signing-key', 'privateKey', 'private_key', 'accessKey', 'encryptionKey', 'masterKey', 'apiKey', 'api_key', 'api-key', 'apikey', 'x-api-key', 'X-API-KEY', 'APIKey',
    'token', 'accessToken', 'access_token', 'refresh_token', 'refreshToken', 'id_token', 'csrfToken', 'unsubscribeToken', 'authToken', 'sessionToken', 'webhook_secret', 'authorization', 'cookie', 'set-cookie', 'credentials', 'cvv', 'otp', 'jwt', 'passwordHash'];
  for (const k of secretNames) { assert.equal(isSensitiveKeyName(k), true, k); const o = s(`${k}=VALUE12345 next`); gone(o, 'VALUE12345'); assert.ok(o.includes(k), `key kept for diagnostics: ${k}`); }
  assert.equal(s('refresh_token=r1&x=1'), 'refresh_token=***&x=1');
  assert.equal(s('smtpPassword=p@ss;next=1'), 'smtpPassword=***;next=1');
});
test('Cookie headers, JWTs, private keys and well-known token formats', () => {
  assert.equal(s('Set-Cookie: sid=abc; Path=/'), 'Set-Cookie: ***');
  gone(s('bad jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123_def'), 'eyJhbGci');
  assert.equal(s('-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----'), '[private key redacted]');
  gone(s('stripe sk_live_abcdefgh12345678 declined'), 'abcdefgh1234'); gone(s('key AKIAIOSFODNN7EXAMPLE'), 'AKIAIOSFODNN7EXAMPLE');
});
test('nested / compound messages: several credentials in one message, host context kept', () => {
  const o = s('Send failed via smtp://u:p4ss@mail.example.com:465: {"client_secret":"cs-1","retry":2} Authorization: Bearer tok123.abc password=hunter2 order=ORD-9');
  gone(o, 'p4ss', 'cs-1', 'tok123', 'hunter2');
  for (const keep of ['mail.example.com:465', '"retry":2', 'order=ORD-9', 'Send failed']) assert.ok(o.includes(keep), keep);
  const err = new Error('outer: inner password_confirmation=abc12345 failed'); gone(s(err), 'abc12345');
});
test('ordinary messages are unchanged', () => {
  for (const m of ['smtp down', 'connect ECONNREFUSED 10.0.0.1:587', 'order not found: id=42', 'Invalid token: expired', 'Bearer token missing', 'Basic authentication failed',
    'tokenCount=5', 'token_expires_at=2026-01-01', 'passwordChanged=true', 'key not found', 'Unknown column apiKeyId=7', 'send failed: 535 5.7.8 Username and Password not accepted',
    'Unique constraint failed on the fields: (`dedupeKey`)', 'timeout after 30000ms', 'Cannot read properties of undefined (reading \'email\')'])
    assert.equal(s(m), m, m);
  assert.equal(s(undefined), 'unknown error'); assert.equal(s('x'.repeat(900)).length, 500);
});
test('NEGATIVE CONTROL: the Task 05 first-version patterns leaked the four reported names; the new sanitizer does not', () => {
  const legacy = (m) => m
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]*@/gi, '$1***@')
    .replace(/\b((?:access|refresh|api|auth|session|csrf|id)?[_-]?(?:token|secret|password|passwd|pwd|key|apikey))(\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;&]+)/gi, '$1$2***');
  for (const m of ['client_secret=LEAK1', 'secretKey=LEAK2', 'password_confirmation=LEAK3', 'signingKey=LEAK4']) {
    assert.equal(legacy(m).includes('LEAK'), true, `legacy should leak: ${m}`);
    assert.equal(s(m).includes('LEAK'), false, `new must not leak: ${m}`);
  }
});

// ---- guard: every queue-related log path goes through the shared sanitizer ----
const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
test('GUARD: no queue-related log line interpolates a raw error message', () => {
  const files = ['./jobs.service.ts', '../queue/bull-workers.ts', '../redis/redis.service.ts', '../modules/orders/order-email.processor.ts', '../modules/campaign-reminder/campaign-reminder.service.ts', '../modules/campaign-reminder/campaign-reminder.processor.ts'];
  for (const f of files) assert.equal(/err(or)? instanceof Error \? err(or)?\.message/.test(read(f).replace(/sanitizeJobError\(err\.message\.replace/g, '')), false, `raw error message in ${f}`);
  // the redis / queue logs that keep their URL-specific replace additionally pass through the shared sanitizer
  for (const f of ['./jobs.service.ts', '../redis/redis.service.ts']) assert.match(read(f), /sanitizeJobError\(err\.message\.replace\(/, f);
  const orders = read('../modules/orders/orders.service.ts');
  for (const marker of ['Failed to enqueue ${emailEvent} email', 'Queue nudge failed for order']) {
    const line = orders.split('\n').find((l) => l.includes(marker)); assert.ok(line, marker); assert.match(line, /sanitizeJobError\(err\)/, marker);
  }
  const proc = read('../modules/orders/order-email.processor.ts'); assert.match(proc, /sanitizeJobError\(err\)/);
  const jobs = read('./jobs.service.ts'); assert.match(jobs, /const err = \(permanent \? 'permanent failure: ' : ''\) \+ sanitizeJobError\(cause\)/);
});
