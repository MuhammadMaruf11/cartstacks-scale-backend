/* eslint-disable no-console */
// Verifies the email provider layer against the REAL nodemailer, using a local fake SMTP server (no credentials, no
// internet, nothing is sent anywhere). NOT executed in the delivery sandbox (nodemailer is not installed there);
// run it on your machine:
//
//   npx ts-node --transpile-only scripts/newsletter/verify-smtp-contract.ts
//
// It checks that nodemailer's real error codes map to the outcomes the dispatcher relies on, and, using the server's
// own record of what it RECEIVED, that:
//   * an UNKNOWN outcome (connection dropped / reply never came after the body was sent) is a real situation, and
//   * after it, the fallback provider receives NOTHING (no duplicate), while safe failures DO fall back.
// A FAIL means the classifier disagrees with real nodemailer behaviour: do not enable EMAIL_FALLBACK_ENABLED until fixed.
import { readSmtpEnv } from '../../src/config/smtp.config';
import { EmailDeliveryOrchestrator } from '../../src/modules/email/email-delivery';
import { SmtpEmailProvider, type DeliveryOutcome } from '../../src/modules/email/email-provider';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { startFakeSmtp } = require('./fake-smtp-server.js') as { startFakeSmtp: (mode?: string) => Promise<Fake> };

interface Fake { port: number; received: Array<{ body: string }>; close: () => Promise<void> }
const FAST = { connectionTimeout: 1500, greetingTimeout: 1500, socketTimeout: 2000 };
const msg = { to: 'customer@example.org', subject: 'Contract test', html: '<p>hello</p>', text: 'hello' };
const results: boolean[] = [];
const check = (name: string, ok: boolean, extra = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  - ' + extra : ''}`); };

const provider = (id: string, port: number, pool = false) =>
  new SmtpEmailProvider(id, readSmtpEnv({
    SMTP_HOST: '127.0.0.1', SMTP_PORT: String(port), SMTP_SECURE: 'false',
    SMTP_USER: 'user', SMTP_PASSWORD: 'pass', SMTP_FROM_ADDRESS: 'shop@example.com',
  }), 'SMTP', { timeouts: FAST, pool });

async function single(mode: string, expect: { outcome: DeliveryOutcome; notAccepted: boolean; received: number }) {
  const s = await startFakeSmtp(mode);
  const p = provider('smtp', s.port);
  const r = await p.send(msg);
  p.close();
  check(`${mode.padEnd(17)} -> ${expect.outcome.padEnd(9)} notAccepted=${expect.notAccepted}, server received ${expect.received}`,
    r.outcome === expect.outcome && r.notAccepted === expect.notAccepted && s.received.length === expect.received,
    `got ${r.outcome}/notAccepted=${r.notAccepted}/code=${r.code}/received=${s.received.length}`);
  await s.close();
}

async function main() {
  console.log('--- single provider: nodemailer errors -> normalised outcome ---');
  await single('accept', { outcome: 'ACCEPTED', notAccepted: false, received: 1 });
  await single('auth535', { outcome: 'AUTH', notAccepted: true, received: 0 });
  await single('rcpt550', { outcome: 'PERMANENT', notAccepted: true, received: 0 });
  await single('rcpt452', { outcome: 'TEMPORARY', notAccepted: true, received: 0 });
  await single('mail452', { outcome: 'TEMPORARY', notAccepted: true, received: 0 });
  await single('data451', { outcome: 'TEMPORARY', notAccepted: true, received: 1 }); // server said "not accepted"
  await single('data554', { outcome: 'PERMANENT', notAccepted: true, received: 1 });
  await single('close-after-data', { outcome: 'UNKNOWN', notAccepted: false, received: 1 }); // the dangerous one
  await single('stall-after-data', { outcome: 'UNKNOWN', notAccepted: false, received: 1 }); // the dangerous one
  await single('stall-greeting', { outcome: 'TEMPORARY', notAccepted: true, received: 0 });
  {
    const s = await startFakeSmtp('accept'); const port = s.port; await s.close(); // nothing listens there any more
    const r = await provider('smtp', port).send(msg);
    check('connection refused -> TEMPORARY notAccepted=true', r.outcome === 'TEMPORARY' && r.notAccepted, `got ${r.outcome}/${r.code}`);
  }
  {
    const s = await startFakeSmtp('accept'); const p = provider('smtp', s.port, true);
    const rs = [await p.send(msg), await p.send(msg), await p.send(msg)]; p.close();
    check('pooled connection: 3 sequential sends all accepted and all received', rs.every((r) => r.outcome === 'ACCEPTED') && s.received.length === 3, `received=${s.received.length}`);
    await s.close();
  }
  {
    const s = await startFakeSmtp('accept'); const p = provider('smtp', s.port);
    const r = await p.send({ ...msg, headers: { 'List-Unsubscribe': '<https://shop.example/unsubscribe?t=abc>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } });
    const body = s.received[0]?.body ?? '';
    check('List-Unsubscribe and One-Click headers really reach the wire', r.outcome === 'ACCEPTED' && /List-Unsubscribe: <https:\/\/shop\.example\/unsubscribe\?t=abc>/i.test(body) && /List-Unsubscribe-Post: List-Unsubscribe=One-Click/i.test(body));
    await p.close?.(); await s.close();
  }

  console.log('\n--- two providers: fallback must never duplicate ---');
  async function pair(label: string, modeA: string, enabled: boolean, expect: { outcome: DeliveryOutcome; provider: string; a: number; b: number }) {
    const A = await startFakeSmtp(modeA); const B = await startFakeSmtp('accept');
    const o = new EmailDeliveryOrchestrator([provider('smtp', A.port), provider('smtp2', B.port)], enabled);
    const r = await o.send(msg); o.close();
    check(`${label}: ${r.outcome} via ${r.provider}; primary received ${A.received.length}, secondary received ${B.received.length}`,
      r.outcome === expect.outcome && r.provider === expect.provider && A.received.length === expect.a && B.received.length === expect.b);
    await A.close(); await B.close();
  }
  await pair('login refused, fallback ON     ', 'auth535', true, { outcome: 'ACCEPTED', provider: 'smtp2', a: 0, b: 1 });
  await pair('login refused, fallback OFF    ', 'auth535', false, { outcome: 'AUTH', provider: 'smtp', a: 0, b: 0 });
  await pair('recipient 4xx, fallback ON     ', 'rcpt452', true, { outcome: 'ACCEPTED', provider: 'smtp2', a: 0, b: 1 });
  await pair('bad recipient 550, fallback ON ', 'rcpt550', true, { outcome: 'PERMANENT', provider: 'smtp', a: 0, b: 0 });
  await pair('dropped after body, fallback ON', 'close-after-data', true, { outcome: 'UNKNOWN', provider: 'smtp', a: 1, b: 0 });
  await pair('no reply after body, fallback ON', 'stall-after-data', true, { outcome: 'UNKNOWN', provider: 'smtp', a: 1, b: 0 });
}

main().then(() => {
  const failed = results.filter((x) => !x).length;
  console.log(`\n${failed === 0 ? `ALL ${results.length} CHECKS PASSED` : `${failed} CHECK(S) FAILED`}`);
  process.exit(failed === 0 ? 0 : 1);
}).catch((e) => { console.error('ERROR', e); process.exit(2); });
