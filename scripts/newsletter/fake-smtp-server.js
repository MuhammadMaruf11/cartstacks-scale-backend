'use strict';
// Minimal, programmable SMTP server for contract tests (no dependencies). It speaks just enough SMTP
// (EHLO, AUTH PLAIN/LOGIN, MAIL, RCPT, DATA, RSET, NOOP, QUIT) to let a real client send a message, and it can be told
// to misbehave at an exact point. It records every message whose body it fully RECEIVED, which is the ground truth
// for "did the provider actually get it?" (used to prove an UNKNOWN outcome is a real possibility, and that a
// fallback provider was NOT used when it must not be).
//
// modes: accept | auth535 | mail452 | rcpt550 | rcpt452 | data451 | data554 | close-after-data | stall-after-data | stall-greeting
const net = require('net');

function startFakeSmtp(mode = 'accept', opts = {}) {
  const received = []; // { from, to: [...], body }
  const sockets = new Set();
  const user = opts.user ?? 'user';
  const pass = opts.pass ?? 'pass';
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => undefined);
    const send = (l) => { if (!sock.destroyed) sock.write(l + '\r\n'); };
    let buf = '';
    let st = { from: null, to: [], inData: false, body: '', auth: null };
    if (mode === 'stall-greeting') return; // accept the TCP connection and say nothing
    send('220 fake.local ESMTP ready');
    const reset = () => { st = { ...st, from: null, to: [], inData: false, body: '' }; };
    const handle = (line) => {
      if (st.auth === 'login-user') { st.auth = 'login-pass'; st.u = Buffer.from(line, 'base64').toString(); return send('334 UGFzc3dvcmQ6'); }
      if (st.auth === 'login-pass') {
        st.auth = null;
        const ok = mode !== 'auth535' && st.u === user && Buffer.from(line, 'base64').toString() === pass;
        return send(ok ? '235 2.7.0 Authentication successful' : '535 5.7.8 Authentication credentials invalid');
      }
      const up = line.toUpperCase();
      if (up.startsWith('EHLO') || up.startsWith('HELO')) { send('250-fake.local'); send('250-AUTH PLAIN LOGIN'); return send('250 8BITMIME'); }
      if (up.startsWith('AUTH PLAIN')) {
        const parts = Buffer.from(line.split(' ')[2] || '', 'base64').toString().split('\0');
        const ok = mode !== 'auth535' && parts[1] === user && parts[2] === pass;
        return send(ok ? '235 2.7.0 Authentication successful' : '535 5.7.8 Authentication credentials invalid');
      }
      if (up.startsWith('AUTH LOGIN')) { st.auth = 'login-user'; return send('334 VXNlcm5hbWU6'); }
      if (up.startsWith('MAIL FROM')) {
        if (mode === 'mail452') return send('452 4.3.1 Insufficient system storage');
        st.from = line.slice(10); return send('250 2.1.0 OK');
      }
      if (up.startsWith('RCPT TO')) {
        if (mode === 'rcpt550') return send('550 5.1.1 No such user here');
        if (mode === 'rcpt452') return send('452 4.2.2 Mailbox full, try later');
        st.to.push(line.slice(8)); return send('250 2.1.5 OK');
      }
      if (up === 'DATA') { st.inData = true; return send('354 End data with <CR><LF>.<CR><LF>'); }
      if (up === 'RSET') { reset(); return send('250 2.0.0 OK'); }
      if (up === 'NOOP') return send('250 2.0.0 OK');
      if (up === 'QUIT') { send('221 2.0.0 Bye'); return sock.end(); }
      send('502 5.5.2 Command not recognized');
    };
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      for (;;) {
        if (st.inData) {
          const end = buf.indexOf('\r\n.\r\n');
          if (end < 0) { st.body += buf; buf = ''; return; }
          st.body += buf.slice(0, end);
          buf = buf.slice(end + 5);
          st.inData = false;
          // the whole body has now been RECEIVED by this server
          received.push({ from: st.from, to: st.to.slice(), body: st.body });
          const body = st.body; reset();
          if (mode === 'close-after-data') { sock.destroy(); return; }
          if (mode === 'stall-after-data') return; // never reply
          if (mode === 'data451') send('451 4.3.0 Temporary local problem, try later');
          else if (mode === 'data554') send('554 5.7.1 Message rejected as spam');
          else send('250 2.0.0 OK queued as FAKE' + received.length + ' (' + body.length + ' bytes)');
          continue;
        }
        const nl = buf.indexOf('\r\n');
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        handle(line);
      }
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({
        port: server.address().port,
        received,
        close: () => new Promise((r) => { sockets.forEach((s) => s.destroy()); server.close(() => r()); }),
      }),
    ),
  );
}
module.exports = { startFakeSmtp };
