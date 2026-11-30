const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const ApiToken = require('../models/ApiToken');
const ApiRequestLog = require('../models/ApiRequestLog');
const T = require('../utils/apiTokens');
const { DEFAULT_RETENTION_DAYS, getRetentionDays, setRetentionDays } = require('../config/apiTelemetry');
const { apiTokenAuth, createTokenRateLimit } = require('../middleware/apiToken');
const { captureApiRequest, normalizedEndpoint } = require('../middleware/apiRequestTelemetry');

test('telemetry normalizes identifiers and query strings to known route templates', () => {
  assert.equal(normalizedEndpoint('GET', '/bookings/MKI-PRIVATE?email=private@example.com'), '/bookings/:reference');
  assert.equal(normalizedEndpoint('GET', '/courts/507f1f77bcf86cd799439011/availability/'), '/courts/:id/availability');
  assert.equal(normalizedEndpoint('GET', '/unexpected/private-value'), '/other');
});

test('request log schema expires records after the configured retention period', () => {
  const ttl = ApiRequestLog.schema.indexes().find(([keys, options]) => keys.expiresAt === 1 && options.expireAfterSeconds === 0);
  assert.ok(ttl);
});

test('authenticated API responses, including rate limits, are logged without request secrets', async (t) => {
  const priorRetention = getRetentionDays();
  setRetentionDays(DEFAULT_RETENTION_DAYS);
  t.after(() => setRetentionDays(priorRetention));
  const tokenModel = { findOne: ApiToken.findOne, updateOne: ApiToken.updateOne };
  const originalFindOneAndUpdate = ApiToken.findOneAndUpdate;
  const originalCreate = ApiRequestLog.create;
  const records = [];
  const made = T.newToken();
  const tokenDoc = {
    _id: `telemetry-${made.prefix}`,
    hash: made.hash,
    prefix: made.prefix,
    name: 'Private integration name',
    scopes: ['bookings:read'],
    rateLimit: { limit: 3, window: 'minute' },
    lastUsedAt: new Date(),
    revokedAt: null,
    expiresAt: null,
  };
  ApiToken.findOne = async (query) => query.hash === made.hash ? tokenDoc : null;
  ApiToken.updateOne = async () => ({ acknowledged: true });
  ApiToken.findOneAndUpdate = async (filter, update) => {
    const values = update[0].$set.rateUsage;
    const sameWindow = tokenDoc.rateUsage && tokenDoc.rateUsage.window === values.window
      && tokenDoc.rateUsage.windowStart.getTime() === values.windowStart.getTime();
    tokenDoc.rateUsage = { window: values.window, windowStart: values.windowStart, count: sameWindow ? tokenDoc.rateUsage.count + 1 : 1 };
    return tokenDoc;
  };
  ApiRequestLog.create = async (record) => { records.push(record); return record; };

  const app = express();
  // a fixed clock in the middle of a minute: four calls must not straddle a window boundary (the 4th has to be the 429)
  const limit = createTokenRateLimit({ now: () => Date.UTC(2026, 10, 26, 2, 0, 30) });
  app.use('/api/v1', apiTokenAuth, captureApiRequest);
  app.get('/api/v1/bookings/:reference', limit, (req, res) => res.status(200).json({ success: true }));
  app.use('/api/v1', limit, (req, res) => res.status(404).json({ success: false }));
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
    ApiToken.findOne = tokenModel.findOne;
    ApiToken.updateOne = tokenModel.updateOne;
    ApiToken.findOneAndUpdate = originalFindOneAndUpdate;
    ApiRequestLog.create = originalCreate;
  });

  const call = async (path) => fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    headers: { Authorization: `Bearer ${made.token}` },
  });
  assert.equal((await call('/api/v1/bookings/MKI-PRIVATE?email=private%40example.com')).status, 200);
  assert.equal((await call('/api/v1/unexpected/PRIVATE?secret=query')).status, 404);
  assert.equal((await call('/api/v1/courts/507f1f77bcf86cd799439011/availability?date=2026-01-01')).status, 404);
  assert.equal((await call('/api/v1/bookings/another-private-reference')).status, 429);
  // a record is written when the server finishes its answer, which can be a moment after the client has it
  for (let i = 0; i < 200 && records.length < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));

  assert.deepEqual(records.map(({ endpoint, statusCode }) => [endpoint, statusCode]), [
    ['/bookings/:reference', 200],
    ['/other', 404],
    ['/courts/:id/availability', 404],
    ['/bookings/:reference', 429],
  ]);
  assert.deepEqual(Object.keys(records[0]).sort(), ['createdAt', 'durationMs', 'endpoint', 'expiresAt', 'method', 'statusCode']);
  assert.equal(records[0].method, 'GET');
  assert.ok(records[0].durationMs >= 0);
  assert.equal(records[0].expiresAt - records[0].createdAt, DEFAULT_RETENTION_DAYS * 864e5);
  assert.equal(JSON.stringify(records).includes(made.token), false);
  assert.equal(JSON.stringify(records).includes('MKI-PRIVATE'), false);
  assert.equal(JSON.stringify(records).includes('private@example.com'), false);
});
