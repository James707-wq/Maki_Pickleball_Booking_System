const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const ApiToken = require('../models/ApiToken');
const ApiRequestLog = require('../models/ApiRequestLog');
const Settings = require('../models/Settings');
const adminApiRoutes = require('../routes/apiTokenAdminRoutes');
const { DEFAULT_RETENTION_DAYS, getRetentionDays, setRetentionDays } = require('../config/apiTelemetry');
const twoStep = require('../utils/twoStep');

async function adminApp(t) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = { role: req.headers['x-role'] || 'admin' };
    next();
  });
  app.use('/admin', adminApiRoutes);
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const call = (path, role = 'admin', options = {}) => fetch(`http://127.0.0.1:${server.address().port}/admin${path}`, {
    ...options,
    headers: { 'X-Role': role, ...(options.headers || {}) },
  });
  return { call };
}

test('analytics endpoint returns real aggregate values and limits periods to retention options', async (t) => {
  const originalAggregate = ApiRequestLog.aggregate;
  const pipelines = [];
  ApiRequestLog.aggregate = async (pipeline) => {
    pipelines.push(pipeline);
    return [{
      summary: [{ requests: 4, successful: 3, averageDurationMs: 2.4 }],
      daily: [{ _id: '2026-11-22', requests: 4, successful: 3 }],
      statuses: [{ _id: 200, requests: 3 }, { _id: 500, requests: 1 }],
      endpoints: [{ _id: '/me', requests: 4 }],
    }];
  };
  t.after(() => { ApiRequestLog.aggregate = originalAggregate; });
  const { call } = await adminApp(t);

  const response = await call('/api-requests/analytics?days=7');
  const data = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(data.metrics, {
    requests: 4,
    successRate: 75,
    averageDurationMs: 2,
    mostUsedEndpoint: '/me',
  });
  assert.equal(data.retentionDays, 15);
  assert.equal(data.daily[0].date, '2026-11-22');
  assert.equal(pipelines.length, 1);
  assert.equal(pipelines[0][0].$match.createdAt.$gte instanceof Date, true);

  const invalid = await call('/api-requests/analytics?days=90');
  assert.equal(invalid.status, 400);
  assert.equal(pipelines.length, 1);
  const denied = await call('/api-requests/analytics?days=7', 'staff');
  assert.equal(denied.status, 403);
});

test('activity endpoint validates filters and paginates metadata-only records', async (t) => {
  const originals = {
    countDocuments: ApiRequestLog.countDocuments,
    find: ApiRequestLog.find,
  };
  const calls = [];
  ApiRequestLog.countDocuments = async (filter) => { calls.push({ kind: 'count', filter }); return 1; };
  ApiRequestLog.find = (filter) => {
    calls.push({ kind: 'find', filter });
    const query = {
      select(fields) { calls.push({ kind: 'select', fields }); return this; },
      sort(value) { calls.push({ kind: 'sort', value }); return this; },
      skip(value) { calls.push({ kind: 'skip', value }); return this; },
      limit(value) { calls.push({ kind: 'limit', value }); return this; },
      lean: async () => [{ createdAt: new Date(), method: 'GET', endpoint: '/bookings', statusCode: 200, durationMs: 5 }],
    };
    return query;
  };
  t.after(() => {
    ApiRequestLog.countDocuments = originals.countDocuments;
    ApiRequestLog.find = originals.find;
  });
  const { call } = await adminApp(t);

  const response = await call('/api-requests/activity?q=booking&method=GET&status=success&page=2&limit=1');
  const data = await response.json();
  assert.equal(response.status, 200);
  assert.equal(data.total, 1);
  assert.equal(data.page, 2);
  assert.equal(data.requests[0].endpoint, '/bookings');
  assert.equal(calls.find((item) => item.kind === 'find').filter.endpoint.$in.includes('/bookings'), true);
  assert.deepEqual(calls.find((item) => item.kind === 'find').filter.statusCode, { $gte: 200, $lt: 400 });
  assert.equal(calls.find((item) => item.kind === 'limit').value, 1);
  assert.equal(calls.find((item) => item.kind === 'skip').value, 1);

  const invalid = await call('/api-requests/activity?method=DELETE');
  assert.equal(invalid.status, 400);
});

test('retention settings are persisted and refresh expiry on existing request records', async (t) => {
  const originalGet = Settings.get;
  const originalUpdateMany = ApiRequestLog.updateMany;
  const previousRetention = getRetentionDays();
  setRetentionDays(DEFAULT_RETENTION_DAYS);
  const writeTS = new Date('2026-11-22T12:00:00.000Z');
  const settings = {
    apiTelemetry: { retentionDays: DEFAULT_RETENTION_DAYS },
    writeTS,
    async save() { this.writeTS = new Date(this.writeTS.getTime() + 1); return this; },
  };
  const updates = [];
  Settings.get = async () => settings;
  ApiRequestLog.updateMany = async (...args) => { updates.push(args); return { acknowledged: true }; };
  t.after(() => {
    Settings.get = originalGet;
    ApiRequestLog.updateMany = originalUpdateMany;
    setRetentionDays(previousRetention);
  });
  const { call } = await adminApp(t);

  const emptySettings = new Settings();
  assert.equal(emptySettings.apiTelemetry.retentionDays, DEFAULT_RETENTION_DAYS);
  const current = await call('/api-requests/settings');
  const currentData = await current.json();
  assert.equal(currentData.retentionDays, DEFAULT_RETENTION_DAYS);
  assert.deepEqual(currentData.retentionOptions, [7, 15, 30]);

  const saved = await call('/api-requests/settings', 'admin', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'If-Match': `"${writeTS.toISOString()}"` },
    body: JSON.stringify({ retentionDays: 7 }),
  });
  const savedData = await saved.json();
  assert.equal(saved.status, 200);
  assert.equal(savedData.retentionDays, 7);
  assert.equal(getRetentionDays(), 7);
  assert.equal(updates.length, 1);
  assert.equal(updates[0][1][0].$set.expiresAt.$add[1], 7 * 864e5);

  const invalid = await call('/api-requests/settings', 'admin', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ retentionDays: 14 }),
  });
  assert.equal(invalid.status, 400);
  assert.equal(updates.length, 1);
});

test('changing an API token limit requires a challenge and atomically updates only that active token', async (t) => {
  const originals = {
    findById: ApiToken.findById,
    findOneAndUpdate: ApiToken.findOneAndUpdate,
    checkPin: twoStep.checkPin,
    startChallenge: twoStep.startChallenge,
    challengeView: twoStep.challengeView,
    useChallenge: twoStep.useChallenge,
    alertAdmins: twoStep.alertAdmins,
  };
  const id = '507f1f77bcf86cd799439011';
  const token = {
    _id: id,
    name: 'Door panel',
    prefix: 'mkp_prefix',
    scopes: ['checkins:write'],
    rateLimit: { limit: 100, window: 'minute' },
    rateUsage: { window: 'minute', windowStart: new Date(), count: 8 },
    revokedAt: null,
    expiresAt: null,
    createdAt: new Date(),
  };
  const calls = [];
  ApiToken.findById = () => ({ lean: async () => token });
  ApiToken.findOneAndUpdate = async (...args) => {
    calls.push(args);
    token.rateLimit = args[1].$set.rateLimit;
    return token;
  };
  twoStep.checkPin = async () => ({ ok: true });
  twoStep.startChallenge = async (...args) => {
    calls.push(args);
    return { ok: true, challenge: { _id: 'challenge-id' }, sentTo: [{ label: 'm***@example.com', channel: 'email' }] };
  };
  twoStep.challengeView = () => ({ challengeId: 'challenge-id', sentTo: ['m***@example.com'] });
  twoStep.useChallenge = async (...args) => {
    calls.push(args);
    return { ok: true, challenge: { payload: { tokenId: id, rateLimit: { limit: 120, window: 'minute' } } } };
  };
  twoStep.alertAdmins = () => true;
  t.after(() => {
    ApiToken.findById = originals.findById;
    ApiToken.findOneAndUpdate = originals.findOneAndUpdate;
    twoStep.checkPin = originals.checkPin;
    twoStep.startChallenge = originals.startChallenge;
    twoStep.challengeView = originals.challengeView;
    twoStep.useChallenge = originals.useChallenge;
    twoStep.alertAdmins = originals.alertAdmins;
  });
  const { call } = await adminApp(t);

  const verify = await call(`/api-tokens/${id}/rate-limit/verify`, 'admin', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rateLimit: { limit: 120, window: 'minute' }, pin: '1234' }),
  });
  assert.equal(verify.status, 200);
  assert.equal(calls[0][1], 'api-token-rate-limit');
  assert.deepEqual(calls[0][2], { tokenId: id, rateLimit: { limit: 120, window: 'minute' } });

  const saved = await call(`/api-tokens/${id}/rate-limit`, 'admin', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ challengeId: 'challenge-id', otp: '123456' }),
  });
  const result = await saved.json();
  assert.equal(saved.status, 200);
  assert.deepEqual(calls[1].slice(1), ['api-token-rate-limit', 'challenge-id', '123456']);
  assert.equal(calls[2][0]._id, id);
  assert.deepEqual(calls[2][1].$set.rateLimit, { limit: 120, window: 'minute' });
  assert.equal(result.apiToken.rateLimit.limit, 120);
  assert.equal(result.alertEmailed, true);
});
