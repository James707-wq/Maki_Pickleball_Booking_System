/**
 * Admin side of the third-party integrations. Mounted inside adminRoutes, so every route
 * already requires a signed-in staff/admin account and writes are audit-logged.
 */
const crypto = require('crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');
const mongoose = require('mongoose');
const Booking = require('../models/Booking');
const Settings = require('../models/Settings');
const { authorize } = require('../middleware/auth');
const handleError = require('../utils/handleError');
const U = require('../utils/bookingUtils');
const {
  status, isActive, NAMES, LABELS, CREDENTIAL_KEYS, credentialValues, credentialStatus,
  forgetSwitches, planReset,
} = require('../utils/integrations');
const { syncBookingToCalendar } = require('../utils/integrations/google');
const { getForecast, forecastLocation } = require('../utils/integrations/weather');
const webhook = require('../utils/integrations/webhook');
const { seal, open } = require('../utils/secretBox');
const twoStep = require('../utils/twoStep');
const credentialChecks = require('../utils/credentialChecks');

const router = express.Router();
const bad = (res, message, code = 400) => res.status(code).json({ success: false, message });
const fail = (res, err) => (err.status ? bad(res, err.message, err.status) : handleError(res, err));

router.param('bookingId', (req, res, next, id) => (mongoose.isValidObjectId(id) ? next() : bad(res, 'Not found', 404)));

const credentialCheckLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  requestPropertyName: 'credentialCheckLimit',
  keyGenerator: (req) => String(req.user._id),
  skip: (req) => Boolean(req.body && req.body.clear === true),
  handler: (req, res) => {
    const info = req.credentialCheckLimit || {};
    const reset = info.resetTime ? new Date(info.resetTime).getTime() : Date.now() + 15 * 60 * 1000;
    const retryAfter = Math.max(1, Math.ceil((reset - Date.now()) / 1000));
    res.set('Retry-After', String(retryAfter));
    res.status(429).json({
      success: false,
      code: 'RATE_LIMITED',
      limit: 'credential-check',
      retryAfter,
      message: 'Too many provider credential checks. Try again later.',
    });
  },
});

/** Which integrations are switched on (no secrets), plus what the two-step check needs. */
router.get('/integrations', authorize('settings'), async (req, res) => {
  try {
    const s = await Settings.get();
    res.json({
      success: true,
      integrations: await status(),
      credentials: await credentialStatus(),
      googleCallbackUrl: require('../utils/integrations').googleCallbackUrl(),
      googleCallsPerMinute: (await require('../utils/integrations').googleOAuthConfig('staff')).callsPerMinute,
      facility: { lat: s.facilityLat, lng: s.facilityLng, address: s.facilityAddress },
      security: await twoStep.summary(req.user),
      webhookFailed: await webhook.failedSince(new Date(Date.now() - 24 * 3600e3)), // custom API events that gave up today
      env: require('../utils/envCheck').view(), // backend/.env: values that can't work, edits waiting for a restart (names only)
    });
  } catch (err) { handleError(res, err); }
});

/* -------- Turning integrations on or off: security PIN, then a one-time code (utils/twoStep.js) -------- */

/** Only the switches in `body.switches` that would really change: { changes } or { error, code }. */
async function wantedChanges(body) {
  const given = body && typeof body.switches === 'object' && body.switches ? body.switches : {};
  const names = Object.keys(given).filter((n) => NAMES.includes(n));
  if (!names.length) return { error: 'Nothing to change' };
  if (names.some((n) => typeof given[n] !== 'boolean')) return { error: 'Each switch must be true or false' };
  const now = await status();
  const changes = Object.fromEntries(names.filter((n) => now[n].switchedOn !== given[n]).map((n) => [n, given[n]]));
  if (!Object.keys(changes).length) return { error: 'Already set that way. Reload the page to see the latest settings.', code: 409 };
  return { changes };
}
const sentence = (parts) => (parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0]);
const askText = (changes) => { // "Turn off Weather and turn on Email"
  const s = sentence(Object.entries(changes).map(([n, on]) => `turn ${on ? 'on' : 'off'} ${LABELS[n]}`));
  return s.charAt(0).toUpperCase() + s.slice(1);
};
const doneText = (changes) => Object.entries(changes).map(([n, on]) => `${LABELS[n]} ${on ? 'on' : 'off'}`).join(', '); // "Weather off, Email on"

/**
 * Step 1: check the admin's PIN, keep the change, and send a one-time code to the admin.
 * body: { switches: { weather: false, ... }, pin }  ->  { challengeId, sentTo, expiresAt, resendIn, ... }
 */
router.post('/integrations/verify', authorize('settings'), async (req, res) => {
  try {
    const w = await wantedChanges(req.body);
    if (w.error) return bad(res, w.error, w.code);
    const pin = await twoStep.checkPin(req, req.body.pin);
    if (!pin.ok) return twoStep.reply(res, pin);
    const r = await twoStep.startChallenge(req, 'integrations', { switches: w.changes }, askText(w.changes));
    if (!r.ok) return twoStep.reply(res, r);
    res.locals.auditDetail = `${doneText(w.changes)}; code sent to ${r.sentTo.map((s) => s.label).join(', ')}`;
    res.json({ success: true, what: askText(w.changes), ...twoStep.challengeView(r.challenge, r.sentTo) });
  } catch (err) { handleError(res, err); }
});

/** Send a new code for a change still waiting for one.   body: { challengeId } */
router.post('/integrations/verify/resend', authorize('settings'), async (req, res) => {
  try {
    const r = await twoStep.resendChallenge(req, 'integrations', req.body.challengeId);
    if (!r.ok) return twoStep.reply(res, r);
    res.json({ success: true, ...twoStep.challengeView(r.challenge, r.sentTo) });
  } catch (err) { handleError(res, err); }
});

/**
 * Step 2: the one-time code. Applies the change saved in step 1 (never switches sent with this request)
 * and alerts every admin.   body: { challengeId, otp }
 */
router.put('/integrations', authorize('settings'), async (req, res) => {
  try {
    if (!req.body.challengeId) {
      return bad(res, 'Turning integrations on or off needs your security PIN and a one-time code. Reload the page and try again.', 428);
    }
    const r = await twoStep.useChallenge(req, 'integrations', req.body.challengeId, req.body.otp);
    if (!r.ok) return twoStep.reply(res, r);

    const saved = (r.challenge.payload && r.challenge.payload.switches) || {};
    const changes = Object.fromEntries(Object.entries(saved).filter(([n, on]) => NAMES.includes(n) && typeof on === 'boolean'));
    if (!Object.keys(changes).length) return bad(res, 'Nothing to change');
    await Settings.get(); // creates the settings document the first time
    // only the switches in this change are written, so two admins changing different ones can't undo each other
    await Settings.updateOne({ key: 'main' }, { $set: Object.fromEntries(Object.entries(changes).map(([n, on]) => [`integrationSwitches.${n}`, on])) });
    forgetSwitches();
    await status(); // reload saved credentials now, so alertAdmins sees the email setup that is in use

    res.locals.auditDetail = `${doneText(changes)} (confirmed with PIN and one-time code)`;
    const alertEmailed = twoStep.alertAdmins(req, doneText(changes));
    res.json({ success: true, changed: changes, alertEmailed, integrations: await status() });
  } catch (err) { handleError(res, err); }
});

/* -------- Provider credentials: encrypted overrides for backend/.env -------- */

function credentialChange(body) {
  const b = body || {};
  const service = String(b.service || '');
  if (!CREDENTIAL_KEYS[service]) return { error: 'Choose a supported integration' };
  if (b.clear === true) {
    if ((b.values && Object.keys(b.values).length) || (b.clearFields && b.clearFields.length)) {
      return { error: 'Clear saved credentials or enter new ones, not both' };
    }
    return { service, clear: true, values: {} };
  }
  const rawValues = b.values == null ? {} : b.values;
  if (typeof rawValues !== 'object' || Array.isArray(rawValues)) return { error: 'Enter valid credentials' };
  const allowed = CREDENTIAL_KEYS[service];
  const entries = Object.entries(rawValues);
  if (b.clearFields !== undefined && !Array.isArray(b.clearFields)) return { error: 'Choose valid fields to ignore from backend/.env' };
  const clearFields = b.clearFields || [];
  if (entries.some(([key, value]) => !allowed.includes(key) || typeof value !== 'string')
      || clearFields.some((key) => !allowed.includes(key) || entries.some(([entryKey]) => entryKey === key))) {
    return { error: 'One or more credential fields are not valid for this integration' };
  }
  const values = {};
  for (const [key, raw] of entries) {
    const value = raw.trim();
    if (!value) continue;
    if (value.length > 10000) return { error: `${key} is too long` };
    values[key] = value;
  }
  for (const key of clearFields) values[key] = '';
  if (!Object.keys(values).length) return { error: 'Enter a credential or choose a backend/.env value to ignore' };
  return { service, values };
}

const sealCredential = (value) => seal(`credential:v1:${JSON.stringify({ value })}`);
function openCredential(sealed) {
  const text = open(sealed);
  if (!text.startsWith('credential:v1:')) return null;
  try {
    const parsed = JSON.parse(text.slice('credential:v1:'.length));
    return parsed && typeof parsed.value === 'string' ? parsed.value : null;
  } catch (err) {
    return null;
  }
}

async function validateCredentialValues(service, values) {
  return (await credentialConfiguration(service, values)).problems;
}

async function credentialConfiguration(service, values) {
  const envCheck = require('../utils/envCheck');
  const effective = await credentialValues(service);
  const combined = { ...envCheck.valuesFrom(process.env), ...effective, ...values };
  return {
    values: combined,
    problems: envCheck.findProblems(combined).filter((problem) => problem.service === service),
  };
}

const credentialWhat = (service, fields, clear) => clear
  ? `Clear the admin-saved ${LABELS[service]} credentials and use backend/.env values`
  : `Set ${LABELS[service]} credentials in Integrations (${fields.join(', ')})`;

router.post('/integrations/credentials/verify', authorize('settings'), credentialCheckLimiter, async (req, res) => {
  try {
    const change = credentialChange(req.body);
    if (change.error) return bad(res, change.error);
    let providerCheck = null;
    let providerValues = null;
    if (change.clear) {
      const current = await credentialStatus();
      if (!current[change.service].some((field) => field.source === 'admin' || field.source === 'unreadable')) {
        return bad(res, 'There are no admin-saved credentials to clear', 409);
      }
    }
    if (!change.clear) {
      const configuration = await credentialConfiguration(change.service, change.values);
      const problems = configuration.problems;
      if (problems.length) return res.status(400).json({ success: false, message: problems.map((p) => p.message).join('. '), problems });
      providerValues = configuration.values;
    }
    const what = credentialWhat(change.service, Object.keys(change.values), change.clear);
    const pin = await twoStep.checkPin(req, req.body.pin);
    if (!pin.ok) return twoStep.reply(res, pin);
    if (!change.clear) {
      providerCheck = await credentialChecks.checkProviderCredentials(change.service, providerValues);
      if (!providerCheck.ok) {
        return res.status(providerCheck.status || 400).json({ success: false, message: providerCheck.message });
      }
    }

    // The pending one-time-code challenge stores ciphertext, never plaintext credentials.
    const sealedValues = Object.fromEntries(Object.entries(change.values).map(([key, value]) => [key, sealCredential(value)]));
    const r = await twoStep.startChallenge(req, 'integration-credentials', {
      credentials: { service: change.service, clear: Boolean(change.clear), values: sealedValues },
    }, what);
    if (!r.ok) return twoStep.reply(res, r);
    res.locals.auditDetail = `${what}; code sent to ${r.sentTo.map((s) => s.label).join(', ')}`;
    res.json({ success: true, what, ...(providerCheck ? { credentialCheck: providerCheck } : {}), ...twoStep.challengeView(r.challenge, r.sentTo) });
  } catch (err) { handleError(res, err); }
});

router.post('/integrations/credentials/verify/resend', authorize('settings'), async (req, res) => {
  try {
    const r = await twoStep.resendChallenge(req, 'integration-credentials', req.body.challengeId);
    if (!r.ok) return twoStep.reply(res, r);
    res.json({ success: true, ...twoStep.challengeView(r.challenge, r.sentTo) });
  } catch (err) { handleError(res, err); }
});

router.put('/integrations/credentials', authorize('settings'), async (req, res) => {
  try {
    if (!req.body.challengeId) return bad(res, 'Changing integration credentials needs your security PIN and a one-time code. Reload and try again.', 428);
    const r = await twoStep.useChallenge(req, 'integration-credentials', req.body.challengeId, req.body.otp);
    if (!r.ok) return twoStep.reply(res, r);
    const saved = r.challenge.payload && r.challenge.payload.credentials;
    if (!saved || !CREDENTIAL_KEYS[saved.service] || typeof saved.clear !== 'boolean') return bad(res, 'The saved credential change is invalid', 409);

    const set = {};
    const unset = {};
    if (saved.clear) {
      unset[`integrationCredentials.${saved.service}`] = 1;
    } else {
      if (!saved.values || typeof saved.values !== 'object' || Array.isArray(saved.values)) return bad(res, 'The saved credential change is invalid', 409);
      const plain = {};
      for (const [key, sealed] of Object.entries(saved.values)) {
        if (!CREDENTIAL_KEYS[saved.service].includes(key) || typeof sealed !== 'string') return bad(res, 'The saved credential change is invalid', 409);
        const value = openCredential(sealed);
        if (value === null) return bad(res, 'A saved credential could not be opened. Start the change again.', 409);
        plain[key] = value;
      }
      if (!Object.keys(plain).length) return bad(res, 'The saved credential change is empty', 409);
      const problems = await validateCredentialValues(saved.service, plain);
      if (problems.length) return bad(res, 'The integration settings changed while the code was pending. Start the credential change again.', 409);
      for (const [key, value] of Object.entries(plain)) set[`integrationCredentials.${saved.service}.${key}`] = sealCredential(value);
    }

    await Settings.get();
    await Settings.updateOne({ key: 'main' }, {
      ...(Object.keys(set).length ? { $set: set } : {}),
      ...(Object.keys(unset).length ? { $unset: unset } : {}),
    });
    forgetSwitches();
    await status(); // reload saved credentials now, so alertAdmins sees the email setup that is in use
    if (saved.service === 'googleCalendar') require('../utils/integrations/google').forgetClients();
    if (saved.service === 'email') require('../utils/sendEmail').forgetTransport();

    const what = r.challenge.what || `Changed ${LABELS[saved.service]} credentials`;
    res.locals.auditDetail = `${what} (confirmed with PIN and one-time code)`;
    const alertEmailed = twoStep.alertAdmins(req, what);
    res.json({ success: true, credentials: await credentialStatus(), alertEmailed, integrations: await status() });
  } catch (err) { handleError(res, err); }
});

/** Open-Meteo forecast for the facility location pinned under Location. */
router.get('/integrations/weather', async (req, res) => {
  try {
    if (!(await isActive('weather'))) return res.json({ success: true, weather: null, off: true });
    const loc = forecastLocation(await Settings.get());
    res.json({
      success: true,
      weather: await getForecast(loc.lat, loc.lng),
      location: { label: loc.label, approximate: loc.approximate },
      facility: { address: loc.approximate ? '' : loc.label },
    });
  } catch (err) { fail(res, err); }
});

const NOMINATIM = 'https://nominatim.openstreetmap.org';
const nominatimHeaders = () => ({
  'User-Agent': `MAKIs-PickleBall-Court-Admin/1.0 (${process.env.CLIENT_URL || 'localhost'})`,
  'Accept-Language': 'en',
});
router.get('/integrations/geocode', authorize('settings'), async (req, res) => {
  try {
    if (req.query.lat !== undefined) {
      const lat = Number(req.query.lat); const lng = Number(req.query.lng);
      if (!(lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180)) return bad(res, 'That map location is not valid');
      const r = await fetch(`${NOMINATIM}/reverse?format=jsonv2&zoom=18&lat=${lat}&lon=${lng}`, { headers: nominatimHeaders(), signal: AbortSignal.timeout(10000) });
      const d = r.ok ? await r.json() : {};
      return res.json({ success: true, address: d.display_name || '' });
    }
    const q = String(req.query.q || '').trim().slice(0, 160);
    if (q.length < 3) return bad(res, 'Type at least 3 letters of the address');
    const r = await fetch(`${NOMINATIM}/search?format=jsonv2&limit=5&countrycodes=ph&q=${encodeURIComponent(q)}`, { headers: nominatimHeaders(), signal: AbortSignal.timeout(10000) });
    if (!r.ok) return bad(res, 'Address search is busy right now. Click the map instead.', 502);
    const list = await r.json();
    res.json({ success: true, results: list.map((x) => ({ label: x.display_name, lat: Number(x.lat), lng: Number(x.lon) })) });
  } catch (err) {
    bad(res, 'Address search is not available right now. Click the map instead.', 502);
  }
});

router.post('/integrations/calendar/sync', authorize('settings'), async (req, res) => {
  try {
    if (!(await isActive('googleCalendar'))) return bad(res, 'Google Calendar is not set up or is turned off');
    const from = U.manilaMidnight(U.todayStr());
    const list = await Booking.find({
      date: { $gte: from },
      $or: [{ status: { $in: ['confirmed', 'completed'] } }, { calendarEventId: { $exists: true } }],
    }).select('_id').limit(500);
    const counts = {};
    for (const b of list) {
      const r = await syncBookingToCalendar(b._id);
      counts[r] = (counts[r] || 0) + 1;
    }
    res.json({ success: true, total: list.length, counts });
  } catch (err) { fail(res, err); }
});

const WEBHOOK_CLEARED = {
  'webhook.url': '', 'webhook.secret': '', 'webhook.secretHint': '', 'webhook.secretSetAt': null, 'webhook.events': [], 'webhook.includeContact': false,
};

router.get('/integrations/webhook', authorize('settings'), async (req, res) => {
  try {
    res.json({
      success: true,
      webhook: await webhook.adminView(),
      events: Object.entries(webhook.EVENTS).map(([type, label]) => ({ type, label })),
      retryMinutes: webhook.RETRY_MINUTES,
      deliveries: await webhook.recentDeliveries(20),
      security: await twoStep.summary(req.user),
    });
  } catch (err) { handleError(res, err); }
});

async function webhookChange(body) {
  const b = body || {};
  const now = await webhook.adminView();
  if (b.remove === true) {
    if (!now.url && !now.secretSet) return { error: 'There is nothing to remove', code: 409 };
    return { change: { remove: true }, what: 'Remove the custom API (webhook)' };
  }
  const url = String(b.url || '').trim();
  const problem = webhook.addressProblem(url);
  if (problem) return { error: problem };
  const events = [...new Set(Array.isArray(b.events) ? b.events : [])].filter((e) => webhook.EVENTS[e]);
  if (!events.length) return { error: 'Choose at least one event to send' };
  const includeContact = b.includeContact === true;
  const mode = ['keep', 'generate', 'custom'].includes(b.secretMode) ? b.secretMode : 'generate';
  if (mode === 'keep' && !now.secretReadable) return { error: 'There is no saved secret to keep. Make a new one or enter your own.' };
  let sealed = '';
  let hint = '';
  if (mode === 'custom') {
    const own = String(b.secret || '');
    if (own.length < 16 || own.length > 200 || /\s/.test(own)) return { error: 'Your own secret must be 16 to 200 characters, without spaces' };
    sealed = seal(own); // sealed while it waits for the one-time code, too
    hint = own.slice(-4);
  }
  const same = url === now.url && includeContact === now.includeContact && mode === 'keep'
    && events.length === now.events.length && events.every((e) => now.events.includes(e));
  if (same) return { error: 'Nothing changed', code: 409 };
  const kinds = events.length === Object.keys(webhook.EVENTS).length ? 'all booking events' : `${events.length} kind${events.length === 1 ? '' : 's'} of booking event`;
  const what = `${now.url ? 'Change the custom API' : 'Set up the custom API'}: send ${kinds} to ${new URL(url).host}${includeContact ? ', with customer contact details' : ''}`;
  return { change: { url, events, includeContact, secretMode: mode, sealed, hint }, what };
}

/**
 * Step 1: check the admin's PIN, keep the change, and send a one-time code (like the on/off switches).
 * body: { url, events, includeContact, secretMode: 'keep'|'generate'|'custom', secret, pin }  or  { remove: true, pin }
 */
router.post('/integrations/webhook/verify', authorize('settings'), async (req, res) => {
  try {
    const w = await webhookChange(req.body);
    if (w.error) return bad(res, w.error, w.code);
    const pin = await twoStep.checkPin(req, req.body.pin);
    if (!pin.ok) return twoStep.reply(res, pin);
    const r = await twoStep.startChallenge(req, 'webhook', { webhook: w.change }, w.what);
    if (!r.ok) return twoStep.reply(res, r);
    res.locals.auditDetail = `${w.what}; code sent to ${r.sentTo.map((s) => s.label).join(', ')}`;
    res.json({ success: true, what: w.what, ...twoStep.challengeView(r.challenge, r.sentTo) });
  } catch (err) { handleError(res, err); }
});

/** A new code for a custom API change still waiting for one.   body: { challengeId } */
router.post('/integrations/webhook/verify/resend', authorize('settings'), async (req, res) => {
  try {
    const r = await twoStep.resendChallenge(req, 'webhook', req.body.challengeId);
    if (!r.ok) return twoStep.reply(res, r);
    res.json({ success: true, ...twoStep.challengeView(r.challenge, r.sentTo) });
  } catch (err) { handleError(res, err); }
});

/**
 * Step 2: the one-time code. Saves the change kept in step 1 (never settings sent with this request) and
 * alerts every admin. A secret made here is in this answer only: it is never shown again.   body: { challengeId, otp }
 */
router.put('/integrations/webhook', authorize('settings'), async (req, res) => {
  try {
    if (!req.body.challengeId) {
      return bad(res, 'Changing the custom API needs your security PIN and a one-time code. Reload the page and try again.', 428);
    }
    const r = await twoStep.useChallenge(req, 'webhook', req.body.challengeId, req.body.otp);
    if (!r.ok) return twoStep.reply(res, r);

    const c = (r.challenge.payload && r.challenge.payload.webhook) || {};
    let secret = '';
    let set;
    if (c.remove) {
      set = { ...WEBHOOK_CLEARED };
    } else {
      if (!c.url || !Array.isArray(c.events)) return bad(res, 'Nothing to change');
      set = { 'webhook.url': c.url, 'webhook.events': c.events, 'webhook.includeContact': Boolean(c.includeContact) };
      if (c.secretMode === 'generate') {
        secret = `whsec_${crypto.randomBytes(24).toString('base64url')}`;
        Object.assign(set, { 'webhook.secret': seal(secret), 'webhook.secretHint': secret.slice(-4), 'webhook.secretSetAt': new Date() });
      } else if (c.secretMode === 'custom' && c.sealed) {
        Object.assign(set, { 'webhook.secret': c.sealed, 'webhook.secretHint': c.hint || '', 'webhook.secretSetAt': new Date() });
      }
    }
    await Settings.get(); // creates the settings document the first time
    await Settings.updateOne({ key: 'main' }, { $set: set });
    forgetSwitches();
    await status(); // reload saved credentials now, so alertAdmins sees the email setup that is in use

    const what = r.challenge.what || 'Changed the custom API (webhook)';
    const secretNote = secret ? '; a new signing secret was made' : c.secretMode === 'custom' ? '; their own signing secret was saved' : '';
    res.locals.auditDetail = `${what}${secretNote} (confirmed with PIN and one-time code)`;
    const alertEmailed = twoStep.alertAdmins(req, `${what}${secretNote}`);
    res.json({ success: true, webhook: await webhook.adminView(), alertEmailed, ...(secret ? { secret } : {}) });
  } catch (err) { handleError(res, err); }
});

/** Sends a test event now with the saved address and secret (works while switched off too). */
const lastTest = new Map(); // admin id -> when they last sent a test
router.post('/integrations/webhook/test', authorize('settings'), async (req, res) => {
  try {
    const v = await webhook.adminView();
    if (!v.url || !v.secretReadable) return bad(res, 'Save an address and a secret first');
    const who = String(req.user._id);
    if (Date.now() - (lastTest.get(who) || 0) < 5000) return bad(res, 'Wait a few seconds between tests', 429);
    lastTest.set(who, Date.now());
    const d = await webhook.sendTest();
    res.locals.auditDetail = `Test to ${new URL(v.url).host}: ${d ? d.status : 'not sent'}${d && d.responseStatus ? ` (${d.responseStatus})` : ''}`;
    res.json({ success: true, delivery: d ? webhook.deliveryView(d) : null });
  } catch (err) { handleError(res, err); }
});

/** Sends a failed booking event once more, now. */
router.post('/integrations/webhook/deliveries/:deliveryId/retry', authorize('settings'), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.deliveryId)) return bad(res, 'Not found', 404);
    const d = await webhook.retryDelivery(req.params.deliveryId);
    if (!d) return bad(res, 'Only failed events can be sent again. Reload to see the latest.', 409);
    res.locals.auditDetail = `${d.type}: ${d.status}${d.responseStatus ? ` (${d.responseStatus})` : ''}`;
    res.json({ success: true, delivery: webhook.deliveryView(d) });
  } catch (err) { handleError(res, err); }
});

/* -------- Reset to defaults: every switch back to its default position; the custom API only when asked -------- */

/** What a reset would change right now: { switches, removeWebhook, webhookSet }. */
async function resetPlan(alsoWebhook) {
  const [now, w] = await Promise.all([status(), webhook.adminView()]);
  const webhookSet = Boolean(w.url || w.secretSet);
  return { ...planReset(now, { webhookSet, alsoWebhook }), webhookSet };
}
/** "Reset integrations to defaults: turn on Google Sign-In and Email and remove the custom API (webhook)" */
function resetText(plan) {
  const named = (on) => Object.entries(plan.switches).filter(([, v]) => v === on).map(([n]) => LABELS[n]);
  const parts = [];
  if (named(true).length) parts.push(`turn on ${sentence(named(true))}`);
  if (named(false).length) parts.push(`turn off ${sentence(named(false))}`);
  if (plan.removeWebhook) parts.push('remove the custom API (webhook)');
  return `Reset integrations to defaults: ${sentence(parts)}`;
}
const resetEmpty = (plan) => !Object.keys(plan.switches).length && !plan.removeWebhook;

/** What a reset would change, for the admin console to show before it asks for the PIN. */
router.get('/integrations/reset', authorize('settings'), async (req, res) => {
  try {
    const plan = await resetPlan(false);
    res.json({ success: true, switches: plan.switches, webhookSet: plan.webhookSet, security: await twoStep.summary(req.user) });
  } catch (err) { handleError(res, err); }
});

/** Step 1: check the PIN, keep the reset, send a one-time code.   body: { pin, webhook: true to also remove the custom API } */
router.post('/integrations/reset/verify', authorize('settings'), async (req, res) => {
  try {
    const plan = await resetPlan(Boolean(req.body && req.body.webhook === true));
    if (resetEmpty(plan)) return bad(res, 'Everything is already at the defaults', 409);
    const pin = await twoStep.checkPin(req, req.body.pin);
    if (!pin.ok) return twoStep.reply(res, pin);
    const what = resetText(plan);
    const r = await twoStep.startChallenge(req, 'integrations-reset', { reset: { switches: plan.switches, removeWebhook: plan.removeWebhook } }, what);
    if (!r.ok) return twoStep.reply(res, r);
    res.locals.auditDetail = `${what}; code sent to ${r.sentTo.map((s) => s.label).join(', ')}`;
    res.json({ success: true, what, ...twoStep.challengeView(r.challenge, r.sentTo) });
  } catch (err) { handleError(res, err); }
});

/** A new code for a reset still waiting for one.   body: { challengeId } */
router.post('/integrations/reset/verify/resend', authorize('settings'), async (req, res) => {
  try {
    const r = await twoStep.resendChallenge(req, 'integrations-reset', req.body.challengeId);
    if (!r.ok) return twoStep.reply(res, r);
    res.json({ success: true, ...twoStep.challengeView(r.challenge, r.sentTo) });
  } catch (err) { handleError(res, err); }
});

/**
 * Step 2: the one-time code. Applies exactly the reset shown in step 1 (a switch someone moved since then is left
 * alone) and alerts every admin.   body: { challengeId, otp }
 */
router.put('/integrations/reset', authorize('settings'), async (req, res) => {
  try {
    if (!req.body.challengeId) {
      return bad(res, 'Resetting integrations needs your security PIN and a one-time code. Reload the page and try again.', 428);
    }
    const r = await twoStep.useChallenge(req, 'integrations-reset', req.body.challengeId, req.body.otp);
    if (!r.ok) return twoStep.reply(res, r);

    const saved = (r.challenge.payload && r.challenge.payload.reset) || {};
    const changed = Object.fromEntries(Object.entries(saved.switches || {}).filter(([n, on]) => NAMES.includes(n) && typeof on === 'boolean'));
    const set = Object.fromEntries(Object.entries(changed).map(([n, on]) => [`integrationSwitches.${n}`, on]));
    if (saved.removeWebhook) Object.assign(set, WEBHOOK_CLEARED);
    if (!Object.keys(set).length) return bad(res, 'Nothing to change');
    await Settings.get(); // creates the settings document the first time
    await Settings.updateOne({ key: 'main' }, { $set: set });
    forgetSwitches();
    await status(); // reload saved credentials now, so alertAdmins sees the email setup that is in use

    const what = r.challenge.what || 'Reset integrations to defaults';
    res.locals.auditDetail = `${what} (confirmed with PIN and one-time code)`;
    const alertEmailed = twoStep.alertAdmins(req, what);
    res.json({ success: true, changed, removedWebhook: Boolean(saved.removeWebhook), alertEmailed, integrations: await status() });
  } catch (err) { handleError(res, err); }
});

module.exports = router;
