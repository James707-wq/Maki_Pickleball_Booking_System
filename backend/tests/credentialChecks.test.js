const test = require('node:test');
const assert = require('node:assert/strict');
const { checkProviderCredentials } = require('../utils/credentialChecks');

test('Resend API key is checked without sending an email and is never echoed', async () => {
  const key = 're_private_test_key';
  let request;
  const result = await checkProviderCredentials('email', { RESEND_API_KEY: key }, {
    fetch: async (url, options) => {
      request = { url, options };
      return {
        ok: false,
        status: 400,
        json: async () => ({ name: 'validation_error', message: '"from" is required' }),
      };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'live');
  assert.equal(request.url, 'https://api.resend.com/emails');
  assert.equal(request.options.method, 'POST');
  assert.equal(request.options.headers.Authorization, `Bearer ${key}`);
  assert.equal(request.options.body, '{}');
  assert.match(result.message, /no email was sent/);
  assert.equal(JSON.stringify(result).includes(key), false);
});

test('provider rejection prevents a Resend API key from passing validation', async () => {
  const key = 're_invalid_test_key';
  const result = await checkProviderCredentials('email', { RESEND_API_KEY: key }, {
    fetch: async () => ({
      ok: false,
      status: 401,
      json: async () => ({ name: 'validation_error', message: 'API key is invalid' }),
    }),
  });
  assert.equal(result.ok, false);
  assert.match(result.message, /Resend rejected the API key/);
  assert.equal(JSON.stringify(result).includes(key), false);
});

test('SMTP validation connects and authenticates without sending an email', async () => {
  let options;
  let closed = false;
  const result = await checkProviderCredentials('email', {
    EMAIL_HOST: 'smtp.example.com',
    EMAIL_PORT: '465',
    EMAIL_USER: 'mailer',
    EMAIL_PASS: 'private-test-password',
  }, {
    createTransport: (config) => {
      options = config;
      return { verify: async () => true, close: () => { closed = true; } };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'live');
  assert.equal(options.secure, true);
  assert.equal(options.auth.pass, 'private-test-password');
  assert.equal(closed, true);
  assert.equal(result.message.includes('No email was sent'), true);
});

test('Google Calendar validation performs a read-only event-list request', async () => {
  let clientConfig;
  let request;
  class FakeJWT {
    constructor(config) { clientConfig = config; }
    async request(options) { request = options; }
  }
  const result = await checkProviderCredentials('googleCalendar', {
    GOOGLE_SERVICE_ACCOUNT_EMAIL: 'court@example.iam.gserviceaccount.com',
    GOOGLE_PRIVATE_KEY: 'line one\\nline two',
    GOOGLE_CALENDAR_ID: 'court@example.com',
  }, { JWT: FakeJWT });
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'live');
  assert.equal(clientConfig.key, 'line one\nline two');
  assert.equal(request.method, 'GET');
  assert.match(request.url, /maxResults=1$/);
  assert.equal(request.url.includes('court%40example.com'), true);
  assert.match(result.message, /No calendar data was changed/);
});

test('Google Calendar: a private key that cannot sign is a key problem; a timeout with a good key is not', async () => {
  const { privateKey } = require('crypto').generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  // what google-auth-library really throws: no HTTP response in either case, and a timeout has no error code
  const failingJWT = (error) => class { async request() { throw error; } };
  const values = (key) => ({ GOOGLE_SERVICE_ACCOUNT_EMAIL: 'court@example.iam.gserviceaccount.com', GOOGLE_PRIVATE_KEY: key, GOOGLE_CALENDAR_ID: 'court@example.com' });

  const badKey = await checkProviderCredentials('googleCalendar', values('-----BEGIN PRIVATE KEY-----\\nnot a key\\n-----END PRIVATE KEY-----'),
    { JWT: failingJWT(Object.assign(new Error('error:1E08010C:DECODER routines::unsupported'), { code: 'ERR_OSSL_UNSUPPORTED' })) });
  assert.equal(badKey.ok, false);
  assert.equal(badKey.status, 400);
  assert.match(badKey.message, /private key could not be used/);

  const timeout = await checkProviderCredentials('googleCalendar', values(privateKey.replace(/\n/g, '\\n')),
    { JWT: failingJWT(new Error('network timeout at: https://www.googleapis.com/calendar/v3/calendars/x/events')) });
  assert.equal(timeout.status, 503);
  assert.match(timeout.message, /could not be reached/);
});

test('Google Sign-In and Turnstile are explicitly reported as format-only', async () => {
  for (const service of ['googleSignIn', 'turnstile']) {
    const result = await checkProviderCredentials(service, {});
    assert.equal(result.ok, true);
    assert.equal(result.mode, 'format-only');
    assert.match(result.message, /format-checked/);
  }
});
