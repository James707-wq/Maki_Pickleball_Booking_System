/**
 * Tests for the API tokens (utils/apiTokens.js, middleware/apiToken.js), run with: npm test.
 * No database: the token model's lookups are replaced by small stand-ins.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const express = require('express');
const ApiToken = require('../models/ApiToken');
const T = require('../utils/apiTokens');
const { apiTokenAuth, requireScope, createTokenRateLimit } = require('../middleware/apiToken');

const API_LIMIT = { limit: 300, windowSeconds: 60, text: '300 per minute' };
const NOW = new Date('2026-11-17T02:00:00.000Z');
let existing = { sameName: false, active: 0 };
ApiToken.exists = async () => (existing.sameName ? { _id: 'x' } : null);
ApiToken.countDocuments = async () => existing.active;
const check = (body) => T.checkSettings(body, { apiLimit: API_LIMIT, now: NOW });
const good = { name: 'Door panel', scopes: ['checkins:write'], rateLimit: { limit: 20, window: 'minute' }, expires: { days: 90 } };

test('a token is mkp_ + 43 random characters; only its hash and first characters are kept', () => {
  const a = T.newToken();
  const b = T.newToken();
  assert.match(a.token, T.TOKEN_RE);
  assert.notEqual(a.token, b.token);
  assert.equal(a.hash, crypto.createHash('sha256').update(a.token).digest('hex'));
  assert.equal(a.prefix, a.token.slice(0, 12));
});

test('good settings pass, tidied up', async () => {
  existing = { sameName: false, active: 0 };
  const r = await check({ ...good, name: '  Door   panel ', scopes: ['checkins:write', 'courts:read', 'courts:read'] });
  assert.equal(r.problems, undefined);
  assert.equal(r.settings.name, 'Door panel');
  assert.deepEqual(r.settings.scopes, ['courts:read', 'checkins:write']);
  assert.deepEqual(r.settings.rateLimit, { limit: 20, window: 'minute' });
  assert.equal(r.settings.expiresAt.getTime(), NOW.getTime() + 90 * 864e5);
  assert.equal((await check({ ...good, expires: { never: true } })).settings.expiresAt, null);
});

test('every problem is reported at once, before anything is saved', async () => {
  existing = { sameName: false, active: 0 };
  const r = await check({ name: '', scopes: [], rateLimit: { limit: 5, window: 'week' }, expires: {} });
  assert.deepEqual(r.problems, [
    'Give the token a name, e.g. "Door panel" or "Bookings sheet"',
    'Choose what the token may do',
    'Choose a rate limit per minute, hour or day',
    'Choose when the token expires',
  ]);
  assert.equal(r.settings, undefined);
});

test('permissions: known ones only, and contact details only with bookings', async () => {
  assert.ok((await check({ ...good, scopes: ['bookings:write'] })).problems.includes('Some of the permissions are not known'));
  assert.ok((await check({ ...good, scopes: ['customers:read'] })).problems.some((p) => /only works together with "See bookings"/.test(p)));
  assert.equal((await check({ ...good, scopes: ['bookings:read', 'customers:read'] })).problems, undefined);
});

test("a token's rate limit can't be more than the API allows anyone", async () => {
  assert.match((await check({ ...good, rateLimit: { limit: 400, window: 'minute' } })).problems[0], /more than the API allows anyone \(300 per minute\): use at most 300 per minute/);
  assert.equal((await check({ ...good, rateLimit: { limit: 18000, window: 'hour' } })).problems, undefined);
  assert.match((await check({ ...good, rateLimit: { limit: 18001, window: 'hour' } })).problems[0], /use at most 18000 per hour/);
  assert.match((await check({ ...good, rateLimit: { limit: 2.5, window: 'minute' } })).problems[0], /whole number from 1 to 100000/);
  const noApiLimit = await T.checkSettings({ ...good, rateLimit: { limit: 5000, window: 'minute' } }, { apiLimit: null, now: NOW });
  assert.equal(noApiLimit.problems, undefined, 'with RATE_LIMIT_API off there is no cap');
});

test('expiry: a real future date, at most a year away', async () => {
  const r = await check({ ...good, expires: { date: '2026-12-31' } });
  assert.equal(r.settings.expiresAt.toISOString(), '2026-12-31T15:59:59.999Z', 'the end of that day in Manila');
  assert.ok((await check({ ...good, expires: { date: '2026-11-01' } })).problems.includes('The expiry date must be in the future'));
  assert.ok((await check({ ...good, expires: { date: '2028-01-01' } })).problems.includes('The expiry date can be at most a year from today'));
  assert.ok((await check({ ...good, expires: { date: '2027-02-30' } })).problems.includes('The expiry date is not a real date'));
  assert.ok((await check({ ...good, expires: { days: 45 } })).problems.includes('Choose when the token expires'));
});

test('no two active tokens with the same name, and at most 20 in use', async () => {
  existing = { sameName: true, active: 3 };
  assert.match((await check(good)).problems[0], /already a token called "Door panel"/);
  existing = { sameName: false, active: T.MAX_ACTIVE };
  assert.match((await check(good)).problems[0], /already 20 tokens in use/);
  existing = { sameName: false, active: 0 };
});

test('the summary admins confirm, and the list never shows the hash', () => {
  const s = { name: 'Door panel', scopes: ['courts:read', 'checkins:write'], rateLimit: { limit: 20, window: 'minute' }, expiresAt: new Date('2027-02-15T15:59:59.999Z') };
  assert.equal(T.describe(s), 'Make API token "Door panel": see courts and their free times and check customers in; 20 per minute; expires Feb 15, 2027');
  assert.equal(T.describe({ ...s, expiresAt: null }).endsWith('never expires'), true);
  const v = T.view({ _id: 'a1', ...s, prefix: 'mkp_abcdefgh', hash: 'secret-hash', expiresAt: new Date('2020-01-01'), revokedAt: null });
  assert.equal(v.status, 'expired');
  assert.equal(JSON.stringify(v).includes('secret-hash'), false);
  assert.equal(T.view({ _id: 'a2', ...s, prefix: 'p', revokedAt: new Date() }).status, 'revoked');
  assert.equal(T.view({ _id: 'a3', ...s, prefix: 'p', scopes: ['unknown:read'] }).status, 'invalid');
});

test('new tokens default to 100 per minute and usage views reset stale counters', () => {
  assert.equal(T.DEFAULT_RATE_LIMIT, 100);
  assert.equal(T.DEFAULT_RATE_WINDOW, 'minute');
  assert.equal(ApiToken.schema.path('rateLimit.limit').defaultValue, 100);
  assert.equal(ApiToken.schema.path('rateLimit.window').defaultValue, 'minute');
  const start = new Date(Math.floor(NOW.getTime() / 60000) * 60000);
  const token = {
    _id: 'usage-token',
    name: 'Usage test',
    prefix: 'mkp_prefix',
    scopes: ['bookings:read'],
    rateLimit: { limit: 100, window: 'minute' },
    rateUsage: { window: 'minute', windowStart: start, count: 25 },
  };
  const current = T.view(token, NOW);
  assert.deepEqual([current.usage.used, current.usage.remaining, current.usage.percentage], [25, 75, 25]);
  assert.equal(current.usage.resetsAt.getTime(), start.getTime() + 60000);
  const stale = T.view({ ...token, rateUsage: { window: 'minute', windowStart: new Date(start.getTime() - 60000), count: 100 } }, NOW);
  assert.deepEqual([stale.usage.used, stale.usage.remaining], [0, 100]);
  const changedWindow = T.view({
    ...token,
    rateLimit: { limit: 100, window: 'hour' },
    rateUsage: { window: 'minute', windowStart: start, count: 99 },
  }, NOW);
  assert.deepEqual([changedWindow.usage.used, changedWindow.usage.remaining], [0, 100]);
});

/* ---------- the /api/v1 gatekeeper, over HTTP ---------- */
const tokens = new Map(); // hash -> token document
function addToken(fields) {
  const { token, hash, prefix } = T.newToken();
  tokens.set(hash, { _id: `id-${prefix}`, prefix, revokedAt: null, expiresAt: null, lastUsedAt: null, scopes: ['bookings:read'], rateLimit: { limit: 100, window: 'minute' }, ...fields });
  return token;
}
async function gate({ clock = () => Date.now(), appWide = null } = {}) {
  const realFind = ApiToken.findOne;
  const realUpdate = ApiToken.updateOne;
  const realFindById = ApiToken.findById;
  const realFindOneAndUpdate = ApiToken.findOneAndUpdate;
  const updates = [];
  ApiToken.findOne = async (q) => tokens.get(q.hash) || null;
  ApiToken.findById = async (id) => [...tokens.values()].find((token) => token._id === id) || null;
  ApiToken.updateOne = async (q, update) => {
    updates.push(q._id);
    const token = [...tokens.values()].find((item) => item._id === q._id);
    if (token) Object.assign(token, update.$set);
  };
  ApiToken.findOneAndUpdate = async (filter, update) => {
    const token = [...tokens.values()].find((item) => item._id === filter._id);
    if (!token || token.revokedAt || (token.expiresAt && token.expiresAt <= clock())
      || token.rateLimit.limit !== filter['rateLimit.limit'] || token.rateLimit.window !== filter['rateLimit.window']) return null;
    const values = update[0].$set.rateUsage;
    const sameWindow = token.rateUsage && token.rateUsage.window === values.window
      && token.rateUsage.windowStart.getTime() === values.windowStart.getTime();
    token.rateUsage = { window: values.window, windowStart: values.windowStart, count: sameWindow ? token.rateUsage.count + 1 : 1 };
    return token;
  };
  const app = express();
  // appWide: the server's own limit for everyone (RATE_LIMIT_API), in front of /api/v1 like in server.js
  if (appWide) require('../middleware/rateLimits').createRateLimits({ RATE_LIMIT_API: appWide }).mount(app);
  const firstLimiter = createTokenRateLimit({ now: clock });
  const secondLimiter = createTokenRateLimit({ now: clock });
  app.use('/api/v1', apiTokenAuth);
  app.get('/api/v1/bookings', requireScope('bookings:read'), firstLimiter, (req, res) => res.json({ success: true, token: req.apiToken.name }));
  app.get('/api/v1/courts', requireScope('courts:read'), secondLimiter, (req, res) => res.json({ success: true, token: req.apiToken.name }));
  app.post('/api/v1/check-ins', requireScope('checkins:write'), firstLimiter, (req, res) => res.json({ success: true }));
  const s = await new Promise((resolve) => { const x = app.listen(0, '127.0.0.1', () => resolve(x)); });
  const call = async (method, path, token, scheme = 'Bearer') => {
    const res = await fetch(`http://127.0.0.1:${s.address().port}${path}`, { method, headers: token ? { Authorization: `${scheme} ${token}` } : {} });
    return { status: res.status, headers: res.headers, json: await res.json() };
  };
  return {
    call,
    updates,
    close: () => {
      s.closeAllConnections();
      s.close();
      ApiToken.findOne = realFind;
      ApiToken.updateOne = realUpdate;
      ApiToken.findById = realFindById;
      ApiToken.findOneAndUpdate = realFindOneAndUpdate;
    },
  };
}

test('/api/v1 refuses missing, unknown, revoked and expired tokens with a clear code', async () => {
  const g = await gate();
  try {
    assert.equal((await g.call('GET', '/api/v1/bookings')).json.code, 'TOKEN_MISSING');
    assert.equal((await g.call('GET', '/api/v1/bookings', 'not-a-token')).json.code, 'TOKEN_INVALID');
    assert.equal((await g.call('GET', '/api/v1/bookings', T.newToken().token)).json.code, 'TOKEN_INVALID', 'well formed, but never made');
    const invalidRecord = await g.call('GET', '/api/v1/bookings', addToken({ name: 'Corrupt', scopes: ['unknown:read'] }));
    assert.deepEqual([invalidRecord.status, invalidRecord.json.code], [401, 'TOKEN_INVALID']);
    const revoked = await g.call('GET', '/api/v1/bookings', addToken({ name: 'Old', revokedAt: new Date('2026-11-10T00:00:00Z') }));
    assert.deepEqual([revoked.status, revoked.json.code], [401, 'TOKEN_REVOKED']);
    assert.match(revoked.json.message, /revoked on Nov 10, 2026/);
    const expired = await g.call('GET', '/api/v1/bookings', addToken({ name: 'Late', expiresAt: new Date('2026-01-01T00:00:00Z') }));
    assert.deepEqual([expired.status, expired.json.code], [401, 'TOKEN_EXPIRED']);
  } finally { g.close(); }
});

test('scope checks do not consume quota; different middleware instances share each token limit', async () => {
  const g = await gate();
  try {
    const sheet = addToken({ name: 'Bookings sheet', scopes: ['bookings:read', 'courts:read'], rateLimit: { limit: 2, window: 'minute' } });
    const panel = addToken({ name: 'Door panel', scopes: ['checkins:write'], rateLimit: { limit: 5, window: 'hour' } });
    const ok = await g.call('GET', '/api/v1/bookings', sheet);
    assert.deepEqual([ok.status, ok.json.token], [200, 'Bookings sheet']);
    assert.equal(ok.headers.get('ratelimit-limit'), '2');
    assert.equal(ok.headers.get('ratelimit-remaining'), '1');
    const no = await g.call('POST', '/api/v1/check-ins', sheet);
    assert.deepEqual([no.status, no.json.code], [403, 'TOKEN_SCOPE']);
    assert.equal(tokens.get(T.hashToken(sheet)).rateUsage.count, 1, 'a denied permission does not consume quota');
    const second = await g.call('GET', '/api/v1/courts', sheet);
    assert.equal(second.status, 200, 'the second limiter observes the first limiter’s persisted count');
    assert.equal(second.headers.get('ratelimit-remaining'), '0');
    assert.ok(Number(second.headers.get('ratelimit-reset')) > 0);
    const over = await g.call('GET', '/api/v1/bookings', sheet);
    assert.deepEqual([over.status, over.json.code, over.json.limit], [429, 'RATE_LIMITED', 'token']);
    assert.equal(over.headers.get('ratelimit-limit'), '2');
    assert.equal(over.headers.get('ratelimit-remaining'), '0');
    assert.ok(Number(over.headers.get('ratelimit-reset')) > 0);
    assert.ok(Number(over.headers.get('retry-after')) > 0);
    assert.match(over.json.message, /API rate limit exceeded.*2 requests per minute/);
    const other = await g.call('POST', '/api/v1/check-ins', panel);
    assert.equal(other.status, 200, 'another token has its own count');
    assert.equal(other.headers.get('ratelimit-limit'), '5');
    assert.equal(other.headers.get('ratelimit-policy'), '5;w=3600');
    assert.deepEqual([...new Set(g.updates)].length, 2, 'last-used is written once per token, not on every request');
  } finally { g.close(); }
});

test('a token rate limit resets at the fixed window boundary and isolates other keys', async () => {
  let time = NOW.getTime();
  const g = await gate({ clock: () => time });
  try {
    const first = addToken({ name: 'One', scopes: ['bookings:read'], rateLimit: { limit: 1, window: 'minute' } });
    const second = addToken({ name: 'Two', scopes: ['bookings:read'], rateLimit: { limit: 1, window: 'minute' } });
    assert.equal((await g.call('GET', '/api/v1/bookings', first)).status, 200);
    assert.equal((await g.call('GET', '/api/v1/bookings', first)).status, 429);
    assert.equal((await g.call('GET', '/api/v1/bookings', second)).status, 200, 'a separate token has a separate counter');
    time += 60 * 1000;
    const reset = await g.call('GET', '/api/v1/bookings', first);
    assert.equal(reset.status, 200);
    assert.equal(reset.headers.get('ratelimit-remaining'), '0');
  } finally { g.close(); }
});

test('behind the app-wide limit, every rate-limit header describes the token', async () => {
  // the app-wide limiter writes "RateLimit: limit=300, ..." first; a client must not read 300 for a 2-request token
  const g = await gate({ appWide: '300/1m' });
  try {
    const sheet = addToken({ name: 'Header sheet', rateLimit: { limit: 2, window: 'minute' } });
    const ok = await g.call('GET', '/api/v1/bookings', sheet);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('ratelimit-limit'), '2');
    assert.equal(ok.headers.get('ratelimit-policy'), '2;w=60');
    assert.match(ok.headers.get('ratelimit'), /^limit=2, remaining=1, reset=\d+$/);
  } finally { g.close(); }
});

test('a per-day limit starts over at midnight Philippine time, not 8:00 AM', async () => {
  // 7:30 AM in Manila is 23:30 UTC the day before: a UTC day would start over in half an hour
  let time = new Date('2026-11-24T07:30:00+08:00').getTime();
  const midnight = new Date('2026-11-25T00:00:00+08:00').getTime();
  const daily = { _id: 'daily', name: 'Daily', prefix: 'mkp_daily', scopes: ['bookings:read'], rateLimit: { limit: 1, window: 'day' } };
  assert.equal(T.view(daily, new Date(time)).usage.resetsAt.getTime(), midnight);
  const g = await gate({ clock: () => time });
  try {
    const token = addToken({ name: 'Daily', rateLimit: { limit: 1, window: 'day' } });
    assert.equal((await g.call('GET', '/api/v1/bookings', token)).status, 200);
    time = new Date('2026-11-24T08:30:00+08:00').getTime(); // past midnight UTC, still the same day in Manila
    const later = await g.call('GET', '/api/v1/bookings', token);
    assert.equal(later.status, 429, 'the same Manila day');
    assert.equal(Number(later.headers.get('retry-after')), Math.ceil((midnight - time) / 1000));
    time = midnight;
    assert.equal((await g.call('GET', '/api/v1/bookings', token)).status, 200, 'a new day in Manila');
  } finally { g.close(); }
});

test('the Authorization scheme name is case-insensitive', async () => {
  const g = await gate();
  try {
    const token = addToken({ name: 'Any case' });
    assert.equal((await g.call('GET', '/api/v1/bookings', token, 'bearer')).status, 200);
    assert.equal((await g.call('GET', '/api/v1/bookings', token, 'BEARER')).status, 200);
    assert.equal((await g.call('GET', '/api/v1/bookings', token, 'Basic')).json.code, 'TOKEN_MISSING');
  } finally { g.close(); }
});
