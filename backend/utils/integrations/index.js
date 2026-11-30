/**
 * Third-party services and whether each one is running.
 *   configured = its keys are in backend/.env or the admin console (maps and weather need none; the custom
 *                API's address and secret are saved from the admin console instead)
 *   switchedOn = an admin hasn't turned it off (admin -> Integrations)
 *   active     = configured AND switchedOn - the only thing the rest of the code should check
 * Never expose secrets from here.
 */
const { open } = require('../secretBox');

const env = (k) => String(process.env[k] || '').trim();
const CREDENTIAL_KEYS = {
  googleSignIn: [
    'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'CUSTOM_GOOGLE_CLIENT_ID', 'CUSTOM_GOOGLE_CLIENT_SECRET',
    'GOOGLE_CALLBACK_URL', 'GOOGLE_AUTH_CALLS_PER_MINUTE',
  ],
  googleCalendar: ['GOOGLE_CALENDAR_ID', 'GOOGLE_SERVICE_ACCOUNT_EMAIL', 'GOOGLE_PRIVATE_KEY'],
  turnstile: ['TURNSTILE_SITE_KEY', 'TURNSTILE_SECRET_KEY'],
  email: ['RESEND_API_KEY', 'RESEND_API_URL', 'EMAIL_FROM', 'EMAIL_HOST', 'EMAIL_PORT', 'EMAIL_USER', 'EMAIL_PASS'],
};
const credentialService = Object.fromEntries(Object.entries(CREDENTIAL_KEYS).flatMap(([name, keys]) => keys.map((key) => [key, name])));

/**
 * Google Sign-In client IDs, one per sign-in page:
 *   staff    = GOOGLE_CLIENT_ID, on the admin sign-in page
 *   customer = CUSTOM_GOOGLE_CLIENT_ID on the customer login and sign-up pages, or GOOGLE_CLIENT_ID when it isn't set
 */
const googleClientIds = () => ({
  staff: value('GOOGLE_CLIENT_ID'),
  customer: value('CUSTOM_GOOGLE_CLIENT_ID') || value('GOOGLE_CLIENT_ID'),
});

function googleCallbackUrl() {
  const configuredUrl = value('GOOGLE_CALLBACK_URL');
  if (configuredUrl) return configuredUrl;
  const clientUrl = env('CLIENT_URL');
  if (!clientUrl) return '';
  try { return new URL('/api/auth/google/callback', clientUrl).toString(); } catch (err) { return ''; }
}

async function googleOAuthConfig(who) {
  await switches();
  const values = Object.fromEntries(CREDENTIAL_KEYS.googleSignIn.map((key) => [key, value(key)]));
  const customer = who === 'customer';
  const ownCustomerClient = customer && Boolean(values.CUSTOM_GOOGLE_CLIENT_ID);
  const clientId = ownCustomerClient ? values.CUSTOM_GOOGLE_CLIENT_ID : values.GOOGLE_CLIENT_ID;
  const clientSecret = ownCustomerClient
    ? values.CUSTOM_GOOGLE_CLIENT_SECRET || (clientId === values.GOOGLE_CLIENT_ID ? values.GOOGLE_CLIENT_SECRET : '')
    : values.GOOGLE_CLIENT_SECRET;
  return {
    clientId,
    clientSecret,
    callbackUrl: googleCallbackUrl(),
    callsPerMinute: Number(values.GOOGLE_AUTH_CALLS_PER_MINUTE) || 20,
  };
}

const NAMES = ['googleSignIn', 'googleCalendar', 'turnstile', 'maps', 'weather', 'email', 'qrCheckin', 'webhook'];
/** Names people see (security codes, alert emails). Keep in step with INTEGRATIONS in frontend/js/admin.js. */
const LABELS = {
  googleSignIn: 'Google Sign-In', googleCalendar: 'Google Calendar', turnstile: 'Cloudflare Turnstile',
  maps: 'Map', weather: 'Weather', email: 'Email', qrCheckin: 'QR check-in',
  webhook: 'Custom API (webhook)',
};

/* On/off switches (and the custom API's saved settings) live in the Settings document; cached briefly so checks stay cheap. */
const CACHE_MS = 15 * 1000;
let cache = { at: 0, switches: null, webhook: null, credentials: {}, credentialState: {} };

function savedCredentials(settings) {
  const saved = settings.integrationCredentials || {};
  const credentials = {};
  const credentialState = {};
  for (const [service, keys] of Object.entries(CREDENTIAL_KEYS)) {
    const stored = saved[service] || {};
    credentials[service] = {};
    credentialState[service] = {};
    for (const key of keys) {
      const sealed = String(stored[key] || '');
      const text = sealed ? open(sealed) : '';
      let plain = '';
      let readable = !sealed;
      if (sealed && text.startsWith('credential:v1:')) {
        try {
          const parsed = JSON.parse(text.slice('credential:v1:'.length));
          if (parsed && typeof parsed.value === 'string') {
            plain = parsed.value;
            readable = true;
          }
        } catch (err) {
          readable = false;
        }
      } else if (sealed && text) {
        plain = text;
        readable = true;
      }
      credentials[service][key] = plain;
      credentialState[service][key] = {
        saved: Boolean(sealed),
        readable,
      };
      if (sealed && !readable) console.error(`Could not read the saved ${key} integration credential; check JWT_SECRET or replace it under Integrations.`);
    }
  }
  return { credentials, credentialState };
}

/** Effective provider value: an admin-saved credential takes precedence over backend/.env. */
function value(key) {
  const service = credentialService[key];
  const saved = service && cache.credentialState[service] && cache.credentialState[service][key];
  if (saved && saved.saved && saved.readable) {
    const stored = cache.credentials[service] && cache.credentials[service][key];
    return String(stored || '').trim();
  }
  return env(key);
}

const configured = {
  googleSignIn: () => Boolean(googleCallbackUrl() && (
    (value('GOOGLE_CLIENT_ID') && value('GOOGLE_CLIENT_SECRET'))
    || (value('CUSTOM_GOOGLE_CLIENT_ID') && (value('CUSTOM_GOOGLE_CLIENT_SECRET')
      || (value('CUSTOM_GOOGLE_CLIENT_ID') === value('GOOGLE_CLIENT_ID') && value('GOOGLE_CLIENT_SECRET'))))
  )),
  googleCalendar: () => Boolean(value('GOOGLE_CALENDAR_ID') && value('GOOGLE_SERVICE_ACCOUNT_EMAIL') && value('GOOGLE_PRIVATE_KEY')),
  turnstile: () => Boolean(value('TURNSTILE_SITE_KEY') && value('TURNSTILE_SECRET_KEY')),
  maps: () => true,    // Leaflet + OpenStreetMap: no key needed
  weather: () => true, // Open-Meteo: no key needed
  email: () => Boolean(value('RESEND_API_KEY') || (value('EMAIL_HOST') && value('EMAIL_USER') && value('EMAIL_PASS'))),
  qrCheckin: () => true, // built in: no key needed
  // an address and a readable signing secret saved under admin -> Integrations (filled in by switches())
  webhook: () => Boolean(cache.webhook && cache.webhook.url && cache.webhook.secretOk),
};

async function switches() {
  if (cache.switches && Date.now() - cache.at < CACHE_MS) return cache.switches;
  try {
    const Settings = require('../../models/Settings');
    const s = await Settings.get();
    const saved = (s.integrationSwitches && s.integrationSwitches.toObject ? s.integrationSwitches.toObject() : s.integrationSwitches) || {};
    const w = s.webhook || {};
    const credentials = savedCredentials(s);
    cache = {
      at: Date.now(),
      switches: Object.fromEntries(NAMES.map((n) => [n, saved[n] !== false])),
      credentials: credentials.credentials,
      credentialState: credentials.credentialState,
      // never the secret itself: only whether it can be used
      webhook: { url: w.url || '', secretOk: Boolean(open(w.secret)), events: [...(w.events || [])], includeContact: Boolean(w.includeContact) },
    };
  } catch (err) {
    console.error('Could not read integration switches:', err.message);
    if (!cache.switches) return Object.fromEntries(NAMES.map((n) => [n, true])); // keys decide until the DB answers
  }
  return cache.switches;
}

/** Call after saving switches, provider credentials or the custom API's settings so changes apply at once. */
const forgetSwitches = () => { cache = { at: 0, switches: null, webhook: null, credentials: {}, credentialState: {} }; };

/** Read the effective values for one provider after loading the saved settings. */
async function credentialValues(service) {
  await switches();
  if (!CREDENTIAL_KEYS[service]) throw new Error(`Unknown integration credential service: ${service}`);
  return Object.fromEntries(CREDENTIAL_KEYS[service].map((key) => [key, value(key)]));
}

/** Safe admin metadata only: whether each credential is saved, from .env, or missing. */
async function credentialStatus() {
  await switches();
  return Object.fromEntries(Object.entries(CREDENTIAL_KEYS).map(([service, keys]) => [service, keys.map((key) => {
    const state = cache.credentialState[service] && cache.credentialState[service][key] || { saved: false, readable: true };
    const savedValue = cache.credentials[service] && cache.credentials[service][key];
    return {
      key,
      source: state.saved ? (state.readable ? 'admin' : 'unreadable') : env(key) ? 'env' : 'none',
      ignoredEnv: Boolean(state.saved && state.readable && !savedValue && env(key)),
      hasValue: Boolean(value(key)),
    };
  })]));
}

/** Each switch's default position, as declared in models/Settings.js (on, for every service today). */
function defaultSwitches() {
  const Settings = require('../../models/Settings');
  return Object.fromEntries(NAMES.map((n) => {
    const path = Settings.schema.path(`integrationSwitches.${n}`);
    return [n, path ? path.defaultValue !== false : true];
  }));
}

/**
 * What "reset to defaults" would change, from status(): { switches: { name: defaultPosition }, removeWebhook }.
 * Only switches that differ from their default are listed. The custom API's settings are only removed when asked.
 */
function planReset(now, { webhookSet = false, alsoWebhook = false } = {}) {
  const defaults = defaultSwitches();
  const switches = Object.fromEntries(NAMES.filter((n) => now[n] && now[n].switchedOn !== defaults[n]).map((n) => [n, defaults[n]]));
  return { switches, removeWebhook: Boolean(alsoWebhook && webhookSet) };
}

/** The custom API's saved settings: { url, secretOk, events, includeContact } (never the secret). */
async function webhookSettings() {
  await switches();
  return cache.webhook || { url: '', secretOk: false, events: [], includeContact: false };
}

/** Is this service configured and switched on? */
async function isActive(name) {
  const sw = await switches(); // loads provider credentials and the custom API settings too
  if (!configured[name] || !configured[name]()) return false;
  return sw[name] !== false;
}

async function status() {
  const sw = await switches();
  const out = {};
  for (const n of NAMES) {
    const c = configured[n]();
    out[n] = { configured: c, switchedOn: sw[n] !== false, active: c && sw[n] !== false };
  }
  // which Google client each sign-in page uses (the admin Integrations page explains it)
  out.googleSignIn.staffClient = Boolean(value('GOOGLE_CLIENT_ID') && value('GOOGLE_CLIENT_SECRET'));
  const customerId = value('CUSTOM_GOOGLE_CLIENT_ID');
  const customerSecret = value('CUSTOM_GOOGLE_CLIENT_SECRET');
  if (customerId && customerId !== value('GOOGLE_CLIENT_ID')) out.googleSignIn.customerClient = customerSecret ? 'own' : 'none';
  else if (customerId) out.googleSignIn.customerClient = out.googleSignIn.staffClient || customerSecret ? 'shared' : 'none'; // same ID as staff
  else out.googleSignIn.customerClient = out.googleSignIn.staffClient ? 'shared' : 'none';
  return out;
}

/** Safe, public values the admin login page needs. */
async function publicConfig() {
  const google = await isActive('googleSignIn') ? {
    staff: await googleOAuthConfig('staff'),
    customer: await googleOAuthConfig('customer'),
  } : { staff: {}, customer: {} };
  return {
    googleClientId: google.staff.clientId || '',
    customerGoogleClientId: google.customer.clientId || '',
    googleSignIn: {
      staff: Boolean(google.staff.clientId && google.staff.clientSecret && google.staff.callbackUrl),
      customer: Boolean(google.customer.clientId && google.customer.clientSecret && google.customer.callbackUrl),
    },
    googleCallbackUrl: google.staff.callbackUrl || google.customer.callbackUrl || googleCallbackUrl(),
    turnstileSiteKey: (await isActive('turnstile')) ? value('TURNSTILE_SITE_KEY') : '',
    // read-only flags so customer pages know what to show; changing them is admin-only
    features: {
      map: await isActive('maps'),
      weather: await isActive('weather'),
      addToCalendar: await isActive('googleCalendar'),
      email: await isActive('email'),
      qrCheckin: await isActive('qrCheckin'),
    },
  };
}

module.exports = {
  env, value, NAMES, LABELS, CREDENTIAL_KEYS, configured, isActive, status, publicConfig, forgetSwitches, webhookSettings,
  googleClientIds, googleOAuthConfig, googleCallbackUrl, credentialValues, credentialStatus, defaultSwitches, planReset,
};
