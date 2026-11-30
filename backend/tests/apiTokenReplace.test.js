/**
 * Tests for replacing an API token (admin -> Security -> API tokens -> Replace), run: npm test.
 * No database: the token model, the sign-in check and the PIN + one-time code are stood in for.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const auth = require('../middleware/auth');
const twoStep = require('../utils/twoStep');
const ApiToken = require('../models/ApiToken');
const T = require('../utils/apiTokens');

/* ---------- a small in-memory token store that understands the filters the routes use ---------- */
let store = [];
let nextId = 1;
const id = () => `64c0000000000000000000${String(nextId++).padStart(2, '0')}`;
const isActive = (t) => !t.revokedAt && (!t.expiresAt || new Date(t.expiresAt) > new Date());
const matches = (t, f) => (f.hash === undefined || t.hash === f.hash)
  && (!f.name || f.name.test(t.name))
  && (f.revokedAt !== null || isActive(t)) // { revokedAt: null, $or: [...] } is the "still active" filter
  && (!f._id || (f._id.$ne !== undefined ? String(t._id) !== String(f._id.$ne) : String(t._id) === String(f._id)));
function add(fields) {
  const t = { _id: id(), prefix: 'mkp_old', hash: `hash-${nextId}`, scopes: ['courts:read', 'bookings:read', 'customers:read', 'checkins:write'],
    rateLimit: { limit: 100, window: 'minute' }, revokedAt: null, expiresAt: new Date(Date.now() + 30 * 864e5), createdAt: new Date(), ...fields };
  store.push(t);
  return t;
}
ApiToken.exists = async (f) => { const t = store.find((x) => matches(x, f)); return t ? { _id: t._id } : null; };
ApiToken.countDocuments = async (f) => store.filter((x) => matches(x, f)).length;
ApiToken.findById = (tid) => ({ lean: async () => { const t = store.find((x) => String(x._id) === String(tid)); return t ? { ...t } : null; } });
ApiToken.create = async (doc) => { const t = { _id: id(), createdAt: new Date(), revokedAt: null, ...doc }; store.push(t); return t; };
ApiToken.findOneAndUpdate = async (f, update) => {
  const t = store.find((x) => matches(x, { _id: f._id }) && (f.revokedAt !== null || !x.revokedAt));
  if (!t) return null;
  Object.assign(t, update.$set);
  return t;
};

/* ---------- the admin's sign-in, PIN and one-time code always pass; the change is kept with the "code" ---------- */
let pending = null;
const alerts = [];
auth.authorize = () => (req, res, next) => { req.user = { _id: 'admin-id', firstName: 'Test', lastName: 'Admin' }; next(); };
twoStep.checkPin = async () => ({ ok: true });
twoStep.startChallenge = async (req, purpose, payload, what) => { pending = { purpose, payload, what }; return { ok: true, challenge: { _id: 'c1' }, sentTo: [{ label: 'a***@example.com' }] }; };
twoStep.challengeView = () => ({ challengeId: 'c1' });
twoStep.useChallenge = async (req, purpose) => (pending && pending.purpose === purpose ? { ok: true, challenge: { payload: pending.payload, what: pending.what } } : { ok: false });
twoStep.alertAdmins = (req, what, opts) => { alerts.push({ what, ...opts }); return true; };
twoStep.reply = (res, r) => res.status(400).json({ success: false, ...r });

async function admin(fn) {
  const app = express();
  app.use(express.json());
  app.use('/api/admin', require('../routes/apiTokenAdminRoutes'));
  const s = await new Promise((resolve) => { const x = app.listen(0, '127.0.0.1', () => resolve(x)); });
  const call = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${s.address().port}/api/admin${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, json: await res.json() };
  };
  try { return await fn(call); } finally { s.close(); }
}
const settings = (fields = {}) => ({ name: 'Local Testing', scopes: ['courts:read', 'bookings:read'], rateLimit: { limit: 100, window: 'minute' }, expires: { days: 30 }, ...fields });
const reset = () => { store = []; pending = null; alerts.length = 0; };

test('a new token may not take an active token\'s name, but its replacement may', () => admin(async (call) => {
  reset();
  const old = add({ name: 'Local Testing' });
  const fresh = await call('POST', '/api-tokens/check', settings());
  assert.equal(fresh.json.ok, false);
  assert.match(fresh.json.problems.join(' '), /already a token called "Local Testing"/);

  const replacing = await call('POST', '/api-tokens/check', settings({ replaces: old._id }));
  assert.equal(replacing.json.ok, true, replacing.json.problems.join(' '));
  assert.match(replacing.json.summary, /^Replace API token "Local Testing" with "Local Testing": see courts .*"Local Testing" stops working at once$/);
}));

test('replacing: one confirmation makes the new token and revokes the old one', () => admin(async (call) => {
  reset();
  const old = add({ name: 'Local Testing' });
  const step1 = await call('POST', '/api-tokens/verify', settings({ name: 'Postman testing', replaces: old._id, pin: '1234' }));
  assert.equal(step1.status, 200);
  assert.deepEqual(pending.payload.replaces, { id: old._id, name: 'Local Testing' });

  const step2 = await call('POST', '/api-tokens', { challengeId: 'c1', otp: '123456' });
  assert.equal(step2.status, 201);
  assert.match(step2.json.token, T.TOKEN_RE);
  assert.deepEqual(step2.json.replaced, { id: old._id, name: 'Local Testing', revoked: true });
  assert.ok(store.find((t) => t._id === old._id).revokedAt, 'the old token is revoked');
  assert.equal(store.find((t) => t._id === old._id).revokedByName, 'Test Admin');
  const made = store.find((t) => t.hash === T.hashToken(step2.json.token));
  assert.deepEqual([made.name, made.scopes, Boolean(made.revokedAt)], ['Postman testing', ['courts:read', 'bookings:read'], false]);
  assert.equal(alerts[0].title, 'API token replaced');
}));

test('a revoked or expired token cannot be replaced, and nothing is made', () => admin(async (call) => {
  reset();
  const revoked = add({ name: 'Old', revokedAt: new Date() });
  const expired = add({ name: 'Older', expiresAt: new Date(Date.now() - 1000) });
  for (const t of [revoked, expired]) {
    const r = await call('POST', '/api-tokens/check', settings({ name: 'New one', replaces: t._id }));
    assert.equal(r.json.ok, false);
    assert.match(r.json.problems.join(' '), /no longer active, so there is nothing to replace/);
  }
  const unknown = await call('POST', '/api-tokens/check', settings({ name: 'New one', replaces: 'not-an-id' }));
  assert.match(unknown.json.problems.join(' '), /token to replace was not found/);

  // revoked between the PIN step and the code: nothing is made
  const live = add({ name: 'Live' });
  await call('POST', '/api-tokens/verify', settings({ name: 'Live', replaces: live._id, pin: '1234' }));
  live.revokedAt = new Date();
  const before = store.length;
  const step2 = await call('POST', '/api-tokens', { challengeId: 'c1', otp: '123456' });
  assert.equal(step2.status, 409);
  assert.match(step2.json.message, /Nothing was made/);
  assert.equal(store.length, before);
}));

test('with all 20 tokens in use, a new token is refused but a replacement fits', () => admin(async (call) => {
  reset();
  for (let i = 0; i < T.MAX_ACTIVE; i += 1) add({ name: `Token ${i}` });
  const fresh = await call('POST', '/api-tokens/check', settings({ name: 'One more' }));
  assert.match(fresh.json.problems.join(' '), /already 20 tokens in use/);
  const replacing = await call('POST', '/api-tokens/check', settings({ name: 'One more', replaces: store[0]._id }));
  assert.equal(replacing.json.ok, true, replacing.json.problems.join(' '));
}));
