/**
 * Tests for the Google sign-in routes (GET /api/auth/google/start and /callback), run: npm test.
 * No database and no calls to Google: Google's code exchange and token check, the user lookup, sessions
 * and the audit log are replaced by stand-ins.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const mongoose = require('mongoose');

mongoose.set('bufferCommands', false); // no database here: the on/off switches fall back to "on"

const { OAuth2Client } = require('google-auth-library');
const User = require('../models/User');
const AuditLog = require('../models/AuditLog');
const sessions = require('../utils/sessions');

const STATE = 'S'.repeat(43);
const APP = 'http://localhost:5000';
const ENV = {
  GOOGLE_CLIENT_ID: 'staff-123.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'staff-secret',
  CUSTOM_GOOGLE_CLIENT_ID: 'customer-456.apps.googleusercontent.com', CUSTOM_GOOGLE_CLIENT_SECRET: 'customer-secret',
  CLIENT_URL: APP, GOOGLE_CALLBACK_URL: null, CORS_ORIGINS: null,
  GOOGLE_AUTH_CALLS_PER_MINUTE: '1000', // the routes' own Google limit (20 a minute) would refuse the later tests
};

/** Runs fn against the auth routes on a local port, with Google, users and sessions stood in for. */
async function withAuthServer({ google = {}, users = {}, env = {} } = {}, fn) {
  const before = {};
  for (const [k, v] of Object.entries({ ...ENV, ...env })) {
    before[k] = process.env[k];
    if (v === null) delete process.env[k]; else process.env[k] = v;
  }
  const real = {
    getToken: OAuth2Client.prototype.getToken,
    verifyIdToken: OAuth2Client.prototype.verifyIdToken,
    findOne: User.findOne,
    create: User.create,
    auditCreate: AuditLog.create,
    start: sessions.start,
    error: console.error,
    warn: console.warn,
  };
  OAuth2Client.prototype.getToken = async () => {
    if (google.exchangeFails) throw new Error('invalid_grant');
    return { tokens: { id_token: 'id-token' } };
  };
  OAuth2Client.prototype.verifyIdToken = async () => {
    if (google.verifyFails) throw new Error('bad token');
    return { getPayload: () => ({ email: google.email || 'player@example.com', email_verified: true, given_name: 'Pat', family_name: 'Player' }) };
  };
  User.findOne = async ({ email }) => users[email] || null;
  User.create = async (fields) => ({ _id: 'new-user', role: 'customer', isActive: true, ...fields }); // first Google sign-in
  AuditLog.create = async () => ({});
  sessions.start = async (req, user) => `session-for-${user.email}`;
  console.error = () => {};
  console.warn = () => {};

  const app = express();
  app.use('/api/auth', require('../routes/authRoutes'));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api/auth`;
  const get = (path, cookie) => fetch(base + path, { redirect: 'manual', headers: cookie ? { cookie } : {} });
  try {
    return await fn({ get });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    OAuth2Client.prototype.getToken = real.getToken;
    OAuth2Client.prototype.verifyIdToken = real.verifyIdToken;
    User.findOne = real.findOne;
    User.create = real.create;
    AuditLog.create = real.auditCreate;
    sessions.start = real.start;
    console.error = real.error;
    console.warn = real.warn;
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}

/** The state cookie set by /start, as the browser sends it back to /callback. */
const stateCookie = (res) => String(res.headers.get('set-cookie') || '').split(';')[0];

/** The result a redirect-mode callback put in the address's #fragment. */
function resultIn(location) {
  const url = new URL(location);
  const match = url.hash.match(/^#google-auth=([A-Za-z0-9_-]+)$/);
  assert.ok(match, `expected a #google-auth= fragment in ${location}`);
  url.hash = '';
  return { page: url.toString(), result: JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8')) };
}

test('redirect sign-in: the page goes to Google and comes back to itself signed in', () => withAuthServer({}, async ({ get }) => {
  const start = await get(`/google/start?portal=customer&state=${STATE}&mode=redirect&return=${encodeURIComponent(`${APP}/register?x=1#old`)}`);
  assert.equal(start.status, 302);
  const google = new URL(start.headers.get('location'));
  assert.equal(google.origin, 'https://accounts.google.com');
  assert.equal(google.searchParams.get('client_id'), ENV.CUSTOM_GOOGLE_CLIENT_ID);
  assert.equal(google.searchParams.get('state'), STATE);

  const back = await get(`/google/callback?state=${STATE}&code=abc`, stateCookie(start));
  assert.equal(back.status, 302);
  assert.equal(back.headers.get('cache-control'), 'no-store');
  const { page, result } = resultIn(back.headers.get('location'));
  assert.equal(page, `${APP}/register?x=1`); // the same page, without its old #fragment
  assert.equal(result.type, 'google-auth-result');
  assert.equal(result.state, STATE);
  assert.equal(result.token, 'session-for-player@example.com');
  assert.equal(result.user.email, 'player@example.com');
}));

test('redirect sign-in: results go only to the app\'s own addresses', () => withAuthServer({}, async ({ get }) => {
  for (const bad of ['https://evil.example/', 'javascript:alert(1)', 'http://user:pw@localhost:5000/', '/relative', '']) {
    const res = await get(`/google/start?portal=customer&state=${STATE}&mode=redirect&return=${encodeURIComponent(bad)}`);
    assert.equal(res.status, 400, bad);
    assert.equal(res.headers.get('location'), null, bad);
    assert.equal(res.headers.get('set-cookie'), null, bad);
  }
}));

test('a tunnel CLIENT_URL with a localhost callback: either address gets its result, nothing else', () => withAuthServer({
  env: { CLIENT_URL: 'https://tunnel.example.com', GOOGLE_CALLBACK_URL: 'http://localhost:5000/api/auth/google/callback' },
}, async ({ get }) => {
  for (const page of ['https://tunnel.example.com/', 'http://localhost:5000/']) {
    const start = await get(`/google/start?portal=customer&state=${STATE}&mode=redirect&return=${encodeURIComponent(page)}`);
    assert.equal(start.status, 302, page);
    const back = await get(`/google/callback?state=${STATE}&code=abc`, stateCookie(start));
    const { page: returnedTo, result } = resultIn(back.headers.get('location'));
    assert.equal(returnedTo, page);
    assert.equal(result.token, 'session-for-player@example.com');
  }
  const other = await get(`/google/start?portal=customer&state=${STATE}&mode=redirect&return=${encodeURIComponent('https://other.trycloudflare.com/')}`);
  assert.equal(other.status, 400);
}));

test('redirect sign-in: every failure comes back to the page as a message, never as raw JSON', () => withAuthServer({
  google: { email: 'stranger@example.com' },
}, async ({ get }) => {
  const startStaff = () => get(`/google/start?portal=staff&state=${STATE}&mode=redirect&return=${encodeURIComponent(`${APP}/admin-login`)}`);

  // not a staff account
  let back = await get(`/google/callback?state=${STATE}&code=abc`, stateCookie(await startStaff()));
  let { result } = resultIn(back.headers.get('location'));
  assert.equal(result.error, 'stranger@example.com is not a staff or admin account here.');
  assert.equal(result.token, undefined);

  // the person cancelled on Google's page
  back = await get(`/google/callback?state=${STATE}&error=access_denied`, stateCookie(await startStaff()));
  ({ result } = resultIn(back.headers.get('location')));
  assert.equal(result.error, 'Google sign-in was cancelled or denied.');
}));

test('redirect sign-in: Google refusing the code or the token is a message too', async () => {
  for (const google of [{ exchangeFails: true }, { verifyFails: true }]) {
    await withAuthServer({ google }, async ({ get }) => {
      const start = await get(`/google/start?portal=customer&state=${STATE}&mode=redirect&return=${encodeURIComponent(`${APP}/`)}`);
      const back = await get(`/google/callback?state=${STATE}&code=abc`, stateCookie(start));
      assert.equal(back.status, 302);
      const { result } = resultIn(back.headers.get('location'));
      assert.match(result.error, /could not be (completed|verified)/);
    });
  }
});

test('verify (admin -> Integrations) comes back to the admin page and signs nobody in', () => withAuthServer({
  users: { 'boss@example.com': { email: 'boss@example.com', role: 'admin', isActive: true } },
  google: { email: 'boss@example.com' },
}, async ({ get }) => {
  const start = await get(`/google/start?portal=staff&purpose=verify&state=${STATE}&mode=redirect&return=${encodeURIComponent(`${APP}/admin`)}`);
  const back = await get(`/google/callback?state=${STATE}&code=abc`, stateCookie(start));
  const { page, result } = resultIn(back.headers.get('location'));
  assert.equal(page, `${APP}/admin`);
  assert.deepEqual([result.verified, result.email, result.token], [true, 'boss@example.com', undefined]);
}));

test('without the state cookie (expired, another browser or address) the callback explains and links back', () => withAuthServer({}, async ({ get }) => {
  const res = await get(`/google/callback?state=${STATE}&code=abc`);
  assert.equal(res.status, 400);
  assert.match(res.headers.get('content-type'), /text\/html/);
  const page = await res.text();
  assert.match(page, /Google sign-in could not be completed/);
  assert.match(page, /href="http:\/\/localhost:5000\/"/);
}));

test('popup sign-in (pages opened before the redirect change) still gets its result page', () => withAuthServer({}, async ({ get }) => {
  const start = await get(`/google/start?portal=customer&state=${STATE}`);
  assert.equal(start.status, 302);
  const back = await get(`/google/callback?state=${STATE}&code=abc`, stateCookie(start));
  assert.equal(back.status, 200);
  const page = await back.text();
  assert.match(page, /window\.opener\.postMessage/);
  assert.match(page, /session-for-player@example\.com/);
}));
