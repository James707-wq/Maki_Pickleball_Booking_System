/**
 * Tests for admin-saved integration credentials (utils/integrations/index.js), run with: npm test.
 * The Settings lookup is replaced; no database or provider calls are made.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const Settings = require('../models/Settings');
const I = require('../utils/integrations');
const { seal } = require('../utils/secretBox');

const TEST_KEY = 'integration-credentials-test-key';
const encode = (value) => {
  const previous = process.env.JWT_SECRET;
  process.env.JWT_SECRET = TEST_KEY;
  const sealed = seal(`credential:v1:${JSON.stringify({ value })}`);
  if (previous === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = previous;
  return sealed;
};

async function withSettings(settings, values, fn) {
  const previousGet = Settings.get;
  const previousEnv = Object.fromEntries([...Object.keys(values), 'JWT_SECRET'].map((key) => [key, process.env[key]]));
  Settings.get = async () => settings;
  process.env.JWT_SECRET = TEST_KEY;
  for (const [key, value] of Object.entries(values)) {
    if (value == null) delete process.env[key]; else process.env[key] = value;
  }
  I.forgetSwitches();
  try { return await fn(); } finally {
    Settings.get = previousGet;
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    I.forgetSwitches();
  }
}

test('admin-saved credentials override backend/.env without exposing values in status', async () => {
  const secret = 'admin-client-id.apps.googleusercontent.com';
  await withSettings({
    integrationSwitches: {},
    integrationCredentials: { googleSignIn: { GOOGLE_CLIENT_ID: encode(secret) } },
    webhook: {},
  }, { GOOGLE_CLIENT_ID: 'env-client-id.apps.googleusercontent.com' }, async () => {
    assert.deepEqual(await I.googleClientIds(), {
      staff: 'env-client-id.apps.googleusercontent.com',
      customer: 'env-client-id.apps.googleusercontent.com',
    });
    await I.status();
    assert.deepEqual(await I.googleClientIds(), { staff: secret, customer: secret });
    const metadata = await I.credentialStatus();
    assert.equal(metadata.googleSignIn.find((item) => item.key === 'GOOGLE_CLIENT_ID').source, 'admin');
    assert.equal(JSON.stringify(metadata).includes(secret), false);
  });
});

test('an explicitly blank admin value ignores the matching backend/.env value', async () => {
  await withSettings({
    integrationSwitches: {},
    integrationCredentials: { email: { RESEND_API_KEY: encode('') } },
    webhook: {},
  }, { RESEND_API_KEY: 're_env_key' }, async () => {
    await I.status();
    assert.equal(I.configured.email(), false);
    const status = await I.credentialStatus();
    const key = status.email.find((item) => item.key === 'RESEND_API_KEY');
    assert.deepEqual({ source: key.source, ignoredEnv: key.ignoredEnv, hasValue: key.hasValue }, {
      source: 'admin', ignoredEnv: true, hasValue: false,
    });
  });
});

test('a provider with no admin override continues to use backend/.env', async () => {
  await withSettings({
    integrationSwitches: {},
    integrationCredentials: {},
    webhook: {},
  }, { GOOGLE_CLIENT_ID: 'env-client-id.apps.googleusercontent.com' }, async () => {
    assert.deepEqual(await I.credentialValues('googleSignIn'), {
      GOOGLE_CLIENT_ID: 'env-client-id.apps.googleusercontent.com',
      GOOGLE_CLIENT_SECRET: '',
      CUSTOM_GOOGLE_CLIENT_ID: '',
      CUSTOM_GOOGLE_CLIENT_SECRET: '',
      GOOGLE_CALLBACK_URL: '',
      GOOGLE_AUTH_CALLS_PER_MINUTE: '',
    });
    const status = await I.credentialStatus();
    assert.equal(status.googleSignIn[0].source, 'env');
    assert.equal(status.googleSignIn[1].source, 'none');
  });
});

test('Google OAuth uses the matching client secret and derives a callback URL from CLIENT_URL', async () => {
  await withSettings({ integrationSwitches: {}, integrationCredentials: {}, webhook: {} }, {
    GOOGLE_CLIENT_ID: 'staff.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'staff-secret',
    CUSTOM_GOOGLE_CLIENT_ID: 'customer.apps.googleusercontent.com',
    CUSTOM_GOOGLE_CLIENT_SECRET: 'customer-secret',
    CLIENT_URL: 'http://localhost:5000',
    GOOGLE_AUTH_CALLS_PER_MINUTE: '35',
  }, async () => {
    assert.deepEqual(await I.googleOAuthConfig('staff'), {
      clientId: 'staff.apps.googleusercontent.com',
      clientSecret: 'staff-secret',
      callbackUrl: 'http://localhost:5000/api/auth/google/callback',
      callsPerMinute: 35,
    });
    assert.equal((await I.googleOAuthConfig('customer')).clientSecret, 'customer-secret');
    const publicSettings = await I.publicConfig();
    assert.equal(JSON.stringify(publicSettings).includes('staff-secret'), false);
    assert.equal(JSON.stringify(publicSettings).includes('customer-secret'), false);
  });
});
