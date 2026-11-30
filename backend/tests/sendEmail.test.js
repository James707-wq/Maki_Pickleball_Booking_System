/**
 * Email through SMTP with the real nodemailer (run: npm test), against a small SMTP server started in this test.
 * Guards nodemailer upgrades: the app's sendEmail (pooled transport, HTML, a calendar attachment) and the
 * admin's SMTP credential check (log in, send nothing). No real mail server and no database are used.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const mongoose = require('mongoose');

mongoose.set('bufferCommands', false); // no database: saved credentials fall back to the environment

/** An SMTP server that accepts AUTH PLAIN for one user and keeps every message it is given. */
async function fakeSmtp({ user, pass }) {
  const received = [];
  const server = net.createServer((socket) => {
    socket.setEncoding('utf8');
    let buf = '';
    let inData = false;
    let msg = { rcpt: [], data: '' };
    const send = (line) => socket.write(`${line}\r\n`);
    send('220 fake.smtp ready');
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (inData) {
          if (line === '.') { inData = false; received.push(msg); msg = { rcpt: [], data: '' }; send('250 OK queued'); }
          else msg.data += `${line.startsWith('..') ? line.slice(1) : line}\r\n`;
          continue;
        }
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === 'EHLO') socket.write('250-fake.smtp\r\n250-AUTH PLAIN\r\n250 8BITMIME\r\n');
        else if (cmd === 'HELO') send('250 fake.smtp');
        else if (cmd === 'AUTH') {
          const [, , b64] = line.split(' ');
          const [, u, p] = Buffer.from(b64 || '', 'base64').toString().split('\0');
          send(u === user && p === pass ? '235 Authentication successful' : '535 Authentication failed');
        } else if (cmd === 'MAIL') { msg.from = line; send('250 OK'); }
        else if (cmd === 'RCPT') { msg.rcpt.push(line); send('250 OK'); }
        else if (cmd === 'DATA') { inData = true; send('354 End data with <CR><LF>.<CR><LF>'); }
        else if (cmd === 'QUIT') { send('221 Bye'); socket.end(); }
        else send('250 OK'); // RSET, NOOP
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: server.address().port, received, close: () => new Promise((resolve) => { server.close(resolve); }) };
}

/** Runs fn with these environment values (null = not set), then puts everything back. */
async function withEnv(values, fn) {
  const before = {};
  for (const [k, v] of Object.entries(values)) {
    before[k] = process.env[k];
    if (v === null) delete process.env[k]; else process.env[k] = v;
  }
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}

test('sendEmail delivers HTML with a calendar attachment through SMTP', async () => {
  const smtp = await fakeSmtp({ user: 'desk@example.com', pass: 'app-password' });
  const log = console.error;
  console.error = () => {}; // "no database" notices from the settings lookup
  const sendEmail = require('../utils/sendEmail');
  try {
    await withEnv({
      RESEND_API_KEY: null, EMAIL_HOST: '127.0.0.1', EMAIL_PORT: String(smtp.port),
      EMAIL_USER: 'desk@example.com', EMAIL_PASS: 'app-password', EMAIL_FROM: "MAKI's Court <desk@example.com>",
    }, () => sendEmail({
      to: 'player@example.com',
      subject: 'Booking MKI-TEST approved',
      html: '<p>See you on court!</p>',
      attachments: [{ filename: 'booking.ics', content: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR', contentType: 'text/calendar' }],
    }));
    assert.equal(smtp.received.length, 1);
    const [m] = smtp.received;
    assert.match(m.from, /<desk@example\.com>/);
    assert.match(m.rcpt[0], /<player@example\.com>/);
    assert.match(m.data, /^Subject: Booking MKI-TEST approved/m);
    assert.match(m.data, /See you on court!/);
    assert.match(m.data, /Content-Type: text\/calendar; name=booking\.ics/);
  } finally {
    sendEmail.forgetTransport(); // close the pooled connection
    console.error = log;
    await smtp.close();
  }
});

test('the SMTP credential check logs in without sending, and refuses a wrong password', async () => {
  const smtp = await fakeSmtp({ user: 'desk@example.com', pass: 'app-password' });
  const { checkProviderCredentials } = require('../utils/credentialChecks');
  const values = (pass) => ({ EMAIL_HOST: '127.0.0.1', EMAIL_PORT: String(smtp.port), EMAIL_USER: 'desk@example.com', EMAIL_PASS: pass, EMAIL_FROM: 'desk@example.com' });
  try {
    const good = await checkProviderCredentials('email', values('app-password'));
    assert.deepEqual([good.ok, good.mode], [true, 'live'], good.message);
    const bad = await checkProviderCredentials('email', values('wrong'));
    assert.equal(bad.ok, false);
    assert.match(bad.message, /could not connect or authenticate/);
    assert.equal(smtp.received.length, 0, 'checking never sends a message');
  } finally {
    await smtp.close();
  }
});
