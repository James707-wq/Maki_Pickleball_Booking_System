/**
 * Tests for the admin provider-credential routes. The auth, two-step flow and Settings writes are stubbed;
 * no database or provider calls are made.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const auth = require('../middleware/auth');
const twoStep = require('../utils/twoStep');
const Settings = require('../models/Settings');
const { open } = require('../utils/secretBox');
const integrations = require('../utils/integrations');
const credentialChecks = require('../utils/credentialChecks');

test('credentials are encrypted in the challenge and stored without returning their values', async () => {
  const savedEnv = Object.fromEntries(['JWT_SECRET', 'RESEND_API_KEY', 'RESEND_API_URL', 'EMAIL_FROM', 'EMAIL_HOST', 'EMAIL_PORT', 'EMAIL_USER', 'EMAIL_PASS']
    .map((key) => [key, process.env[key]]));
  for (const key of Object.keys(savedEnv)) delete process.env[key];
  process.env.JWT_SECRET = 'integration-credential-route-test-key';

  const state = { integrationSwitches: {}, integrationCredentials: {}, webhook: {} };
  const oldSettingsGet = Settings.get;
  const oldSettingsUpdate = Settings.updateOne;
  const oldAuthorize = auth.authorize;
  const oldCheckProviderCredentials = credentialChecks.checkProviderCredentials;
  const old = {
    checkPin: twoStep.checkPin,
    startChallenge: twoStep.startChallenge,
    challengeView: twoStep.challengeView,
    useChallenge: twoStep.useChallenge,
    alertAdmins: twoStep.alertAdmins,
  };
  let pending;
  let challengeStarts = 0;
  let providerResult = {
    ok: true,
    mode: 'live',
    message: 'Provider accepted the credentials.',
  };
  Settings.get = async () => state;
  Settings.updateOne = async (filter, update) => {
    for (const [path, value] of Object.entries(update.$set || {})) {
      const parts = path.split('.');
      let target = state;
      while (parts.length > 1) {
        const part = parts.shift();
        target[part] = target[part] || {};
        target = target[part];
      }
      target[parts[0]] = value;
    }
    return { acknowledged: true };
  };
  auth.authorize = () => (req, res, next) => {
    req.user = { _id: 'admin-id', firstName: 'Test', lastName: 'Admin', email: 'admin@example.com' };
    next();
  };
  twoStep.checkPin = async () => ({ ok: true });
  twoStep.startChallenge = async (req, purpose, payload, what) => {
    challengeStarts += 1;
    pending = { purpose, payload, what };
    return { ok: true, challenge: { _id: 'challenge-id', sends: 1 }, sentTo: [{ label: 'a***@example.com' }] };
  };
  twoStep.challengeView = () => ({ challengeId: 'challenge-id', sentTo: ['a***@example.com'] });
  twoStep.useChallenge = async () => ({ ok: true, challenge: { payload: pending.payload, what: pending.what } });
  twoStep.alertAdmins = () => true;
  credentialChecks.checkProviderCredentials = async () => providerResult;
  integrations.forgetSwitches();

  const router = require('../routes/integrationRoutes');
  const app = express();
  app.use(express.json());
  app.use('/api/admin', router);
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const call = (path, body, method) => fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method: method || 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  try {
    const secret = 're_provider_secret';
    const verify = await call('/api/admin/integrations/credentials/verify', {
      service: 'email',
      values: { RESEND_API_KEY: secret, EMAIL_FROM: 'bookings@example.com' },
      pin: '1234',
    });
    assert.equal(verify.status, 200);
    assert.equal((await verify.clone().json()).credentialCheck.mode, 'live');
    assert.equal(pending.purpose, 'integration-credentials');
    assert.equal(JSON.stringify(pending.payload).includes(secret), false);

    providerResult = { ok: false, status: 400, message: 'Provider rejected the credentials.' };
    const rejected = await call('/api/admin/integrations/credentials/verify', {
      service: 'email',
      values: { RESEND_API_KEY: 're_another_key', EMAIL_FROM: 'bookings@example.com' },
      pin: '1234',
    });
    assert.equal(rejected.status, 400);
    assert.equal((await rejected.json()).message, 'Provider rejected the credentials.');
    assert.equal(challengeStarts, 1);
    providerResult = { ok: true, mode: 'live', message: 'Provider accepted the credentials.' };

    const confirm = await call('/api/admin/integrations/credentials', { challengeId: 'challenge-id', otp: '123456' }, 'PUT');
    assert.equal(confirm.status, 200);
    const result = await confirm.json();
    assert.equal(JSON.stringify(result).includes(secret), false);
    const stored = state.integrationCredentials.email.RESEND_API_KEY;
    assert.notEqual(stored, secret);
    assert.equal(open(stored), `credential:v1:${JSON.stringify({ value: secret })}`);
    assert.equal(result.credentials.email.find((field) => field.key === 'RESEND_API_KEY').source, 'admin');

    const smtp = await call('/api/admin/integrations/credentials/verify', {
      service: 'email',
      clearFields: ['RESEND_API_KEY'],
      values: {
        EMAIL_FROM: 'bookings@example.com',
        EMAIL_HOST: 'smtp.example.com',
        EMAIL_USER: 'mailer',
        EMAIL_PASS: 'smtp-password',
      },
      pin: '1234',
    });
    assert.equal(smtp.status, 200);
    assert.equal(JSON.stringify(pending.payload).includes('smtp-password'), false);
    const switchProvider = await call('/api/admin/integrations/credentials', { challengeId: 'challenge-id', otp: '123456' }, 'PUT');
    assert.equal(switchProvider.status, 200);
    assert.equal(open(state.integrationCredentials.email.RESEND_API_KEY), `credential:v1:${JSON.stringify({ value: '' })}`);
    assert.equal(integrations.configured.email(), true);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    Settings.get = oldSettingsGet;
    Settings.updateOne = oldSettingsUpdate;
    auth.authorize = oldAuthorize;
    credentialChecks.checkProviderCredentials = oldCheckProviderCredentials;
    Object.assign(twoStep, old);
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    integrations.forgetSwitches();
  }
});
