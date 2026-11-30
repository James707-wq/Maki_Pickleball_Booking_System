const crypto = require('crypto');
const nodemailer = require('nodemailer');
const { JWT } = require('google-auth-library');

const live = (message) => ({ ok: true, mode: 'live', message });
const formatOnly = (message) => ({ ok: true, mode: 'format-only', message });
const rejected = (message, status = 400) => ({ ok: false, status, message });

async function checkResend(values, fetchImpl) {
  if (typeof fetchImpl !== 'function') return rejected('Resend could not be reached to validate the API key.', 503);
  let response;
  try {
    response = await fetchImpl(values.RESEND_API_URL || 'https://api.resend.com/emails', { // where sendEmail will post
      method: 'POST',
      headers: {
        Authorization: `Bearer ${values.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: '{}',
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
  } catch (err) {
    return rejected('Could not reach Resend to validate the API key. Check the server connection and try again.', 503);
  }
  if ([401, 403].includes(response.status)) {
    return rejected('Resend rejected the API key. Check that the key is active and copied correctly.');
  }
  if (response.status === 429 || response.status >= 500) {
    return rejected('Resend is temporarily unavailable for credential validation. Try again later.', 503);
  }
  // an accepted key gets a field error for the empty body: 400 validation_error or 422 missing_required_field
  if (response.status === 400 || response.status === 422) {
    let error;
    try { error = await response.json(); } catch (err) { return rejected('Resend returned an unexpected response while validating the API key.', 503); }
    if (error && ['validation_error', 'missing_required_field'].includes(error.name)
        && !/api key is invalid/i.test(String(error.message || ''))) {
      return live('Resend accepted the API key. The check sent an invalid, non-sending request; no email was sent.');
    }
    return rejected('Resend rejected the API key. Check that the key is active and copied correctly.');
  }
  return rejected('Resend returned an unexpected response while validating the API key.', 503);
}

async function checkSmtp(values, createTransport) {
  const port = Number(values.EMAIL_PORT || 587);
  const transport = createTransport({
    host: values.EMAIL_HOST,
    port,
    secure: port === 465,
    auth: { user: values.EMAIL_USER, pass: values.EMAIL_PASS },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 10000,
  });
  try {
    await transport.verify();
    return live('SMTP connected and accepted the credentials. No email was sent.');
  } catch (err) {
    return rejected('SMTP could not connect or authenticate. Check the server, port, username, password, and TLS settings.');
  } finally {
    transport.close();
  }
}

/** Whether Node can load this private key (as stored: .env files write newlines as \n). */
function usablePrivateKey(key) {
  try {
    crypto.createPrivateKey(String(key || '').replace(/\\n/g, '\n'));
    return true;
  } catch (err) {
    return false;
  }
}

async function checkGoogleCalendar(values, JWTClass) {
  const auth = new JWTClass({
    email: values.GOOGLE_SERVICE_ACCOUNT_EMAIL,
    key: values.GOOGLE_PRIVATE_KEY.replace(/\\n/g, '\n'),
    scopes: ['https://www.googleapis.com/auth/calendar.events'],
  });
  const calendarId = encodeURIComponent(values.GOOGLE_CALENDAR_ID);
  try {
    await auth.request({
      url: `https://www.googleapis.com/calendar/v3/calendars/${calendarId}/events?maxResults=1`,
      method: 'GET',
      timeout: 10000,
    });
    return live('Google Calendar accepted the credentials and allowed read access. No calendar data was changed.');
  } catch (err) {
    const status = err && err.response && err.response.status;
    if ([400, 401, 403, 404].includes(status)) {
      return rejected('Google Calendar rejected the credentials or cannot access this calendar. Check the service account, private key, calendar ID, and sharing permissions.');
    }
    // No HTTP answer: either the private key could not sign the request, or Google could not be reached
    // (DNS, refused, or a timeout, which comes back with no error code at all). Ask the key itself which one.
    if (!status && !usablePrivateKey(values.GOOGLE_PRIVATE_KEY)) {
      return rejected('The Google private key could not be used to sign in. Paste the whole private_key value from the service account JSON file.');
    }
    return rejected('Google Calendar could not be reached to validate the credentials. Try again later.', 503);
  }
}

async function checkProviderCredentials(service, values, dependencies = {}) {
  if (service === 'googleSignIn') {
    return formatOnly('Google client IDs were format-checked. A live check requires completing a Google sign-in.');
  }
  if (service === 'turnstile') {
    return formatOnly('Turnstile keys were format-checked. A live check requires completing a Turnstile challenge.');
  }
  if (service === 'googleCalendar') {
    return checkGoogleCalendar(values, dependencies.JWT || JWT);
  }
  if (service === 'email') {
    if (values.RESEND_API_KEY) return checkResend(values, dependencies.fetch || globalThis.fetch);
    if (values.EMAIL_HOST && values.EMAIL_USER && values.EMAIL_PASS) {
      return checkSmtp(values, dependencies.createTransport || nodemailer.createTransport);
    }
    return formatOnly('Email fields were format-checked; no complete Resend or SMTP credentials were provided for a live check.');
  }
  return formatOnly('Credential fields were format-checked; this integration has no provider-side key check.');
}

module.exports = { checkProviderCredentials };
