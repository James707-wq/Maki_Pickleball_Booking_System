const express = require('express');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const { OAuth2Client } = require('google-auth-library');
const User = require('../models/User');
const sendEmail = require('../utils/sendEmail');
const handleError = require('../utils/handleError');
const auditSecurityEvent = require('../utils/securityAudit');
const { verifyTurnstile } = require('../utils/integrations/turnstile');
const { verifyGoogleIdToken } = require('../utils/integrations/google');
const { googleOAuthConfig } = require('../utils/integrations');
const L = require('../utils/loginSecurity');
const sessions = require('../utils/sessions');
const { protect } = require('../middleware/auth');

// txRouter: write routes run as timestamped transactions (abort + restart on conflict)
const router = require('../utils/concurrency').txRouter(express.Router());

// Every sign-in is a session (AF-141): the token carries its id, and signing out or an admin ending it
// stops the token at once (utils/sessions.js).

const userPayload = (u) => ({ id: u._id, firstName: u.firstName, lastName: u.lastName, email: u.email, role: u.role });

const GOOGLE_STATE_RE = /^[A-Za-z0-9_-]{43,128}$/;
// One limiter for starting sign-ins, another for Google coming back, so one sign-in counts once against each.
const googleLimiter = (handler) => rateLimit({
  windowMs: 60 * 1000,
  limit: async () => {
    const config = await googleOAuthConfig('staff');
    return Number.isInteger(config.callsPerMinute) && config.callsPerMinute >= 1 && config.callsPerMinute <= 1000
      ? config.callsPerMinute : 20;
  },
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler,
});
const googleOAuthLimiter = googleLimiter((req, res) => res.status(429).json({ success: false, message: 'Too many Google sign-in requests. Try again in a minute.' }));
// the browser lands on the callback itself, so it gets a page with the way back instead of bare JSON
const googleCallbackLimiter = googleLimiter((req, res) => googleStartOver(res, 'There were too many Google sign-in requests. Wait a minute and try again.', 429));

function googleStateCookie(state) {
  return `google_oauth_${state}`;
}

/*
 * Google sign-in comes back in one of two ways:
 *   redirect (mode=redirect, what the pages use): the whole page goes to Google and comes back to `return`, with
 *     the result in the address's #fragment (never sent to a server). The page checks the state it saved.
 *   popup (the default, for pages opened before this change): a small window hands the result to the page that
 *     opened it. Google's sign-in pages cut a popup off from its opener (Cross-Origin-Opener-Policy: same-origin),
 *     so the result often never arrived and the sign-in looked like it did nothing.
 */
const GOOGLE_RESULT_KEY = 'google-auth';
const GOOGLE_RETURN_MAX = 2000;

/** The app's own addresses, the only ones a sign-in result is sent back to: CLIENT_URL, the callback's, CORS_ORIGINS. */
function googleReturnOrigins(config) {
  const origins = new Set();
  for (const raw of [process.env.CLIENT_URL, config.callbackUrl, ...String(process.env.CORS_ORIGINS || '').split(',')]) {
    try { if (raw && raw.trim()) origins.add(new URL(raw.trim()).origin); } catch (err) { /* not an address */ }
  }
  return origins;
}

/** The page to come back to after Google, without its #fragment, when it is one of the app's addresses; otherwise ''. */
function googleReturnUrl(raw, config) {
  const text = String(raw || '');
  if (!text || text.length > GOOGLE_RETURN_MAX) return '';
  let url;
  try { url = new URL(text); } catch (err) { return ''; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return '';
  if (!googleReturnOrigins(config).has(url.origin)) return '';
  url.hash = '';
  return url.toString();
}

function googleRedirectResult(res, returnTo, message) {
  const payload = Buffer.from(JSON.stringify(message)).toString('base64url');
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  res.redirect(302, `${returnTo}#${GOOGLE_RESULT_KEY}=${payload}`);
}

/** No usable sign-in request to answer (expired, another browser or address): a short page with the way back. */
function googleStartOver(res, why = 'The sign-in took too long, or it was started from another browser or address.', statusCode = 400) {
  let home = '';
  try { home = process.env.CLIENT_URL ? new URL(process.env.CLIENT_URL).origin : ''; } catch (err) { home = ''; }
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  res.set('Cache-Control', 'no-store');
  res.status(statusCode).type('html').send(`<!doctype html><meta charset="utf-8"><title>Google sign-in</title>
    <p>Google sign-in could not be completed. ${esc(why)}</p>
    ${home ? `<p><a href="${esc(home)}/">Back to the sign-in page</a></p>` : '<p>Go back to the sign-in page and try again.</p>'}`);
}

function cookieValue(req, name) {
  const prefix = `${name}=`;
  const item = String(req.headers.cookie || '').split(';').map((part) => part.trim()).find((part) => part.startsWith(prefix));
  if (!item) return '';
  try { return decodeURIComponent(item.slice(prefix.length)); } catch (err) { return ''; }
}

function googlePopupResult(res, origin, message) {
  const safeOrigin = JSON.stringify(origin);
  const safeMessage = JSON.stringify(message).replace(/</g, '\\u003c');
  const channelName = JSON.stringify('maki-google-auth');
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  res.type('html').send(`<!doctype html><meta charset="utf-8"><title>Google sign-in</title>
    <p id="result">Completing Google sign-in…</p>
    <script>
      const result = ${safeMessage};
      let delivered = false;
      if (window.opener && !window.opener.closed) {
        try {
          window.opener.postMessage(result, ${safeOrigin});
          delivered = true;
        } catch (error) {
          console.warn('Google sign-in opener handoff failed:', error.message);
        }
      }
      if (typeof BroadcastChannel === 'function') {
        try {
          const channel = new BroadcastChannel(${channelName});
          channel.postMessage(result);
          channel.close();
          delivered = true;
        } catch (error) {
          console.warn('Google sign-in broadcast handoff failed:', error.message);
        }
      }
      if (delivered) {
        document.getElementById('result').textContent = 'Sign-in complete. Returning to the app…';
        window.close();
      } else {
        document.getElementById('result').textContent = 'Sign-in could not return to the app. Open the app from its http:// or https:// address and try again.';
      }
    </script>`);
}

router.get('/google/start', googleOAuthLimiter, async (req, res) => {
  try {
    const portal = req.query.portal === 'staff' ? 'staff' : req.query.portal === 'customer' ? 'customer' : '';
    const purpose = req.query.purpose === 'verify' ? 'verify' : 'signin';
    const state = String(req.query.state || '');
    if (!portal || !GOOGLE_STATE_RE.test(state)) {
      return res.status(400).json({ success: false, message: 'That Google sign-in request is not valid. Reload the page and try again.' });
    }
    const config = await googleOAuthConfig(portal);
    const redirectMode = req.query.mode === 'redirect';
    const returnTo = redirectMode ? googleReturnUrl(req.query.return, config) : '';
    if (redirectMode && !returnTo) {
      return googleStartOver(res, 'This page is not one of the app\'s own addresses. Open the app from its usual address (CLIENT_URL).');
    }
    if (!(await require('../utils/integrations').isActive('googleSignIn'))
        || !config.clientId || !config.clientSecret || !config.callbackUrl) {
      const message = 'Google sign-in is not set up for this page.';
      if (returnTo) return googleRedirectResult(res, returnTo, { type: 'google-auth-result', state, error: message });
      return res.status(400).json({ success: false, message });
    }
    const client = new OAuth2Client(config.clientId, config.clientSecret, config.callbackUrl);
    const authUrl = client.generateAuthUrl({
      access_type: 'online',
      prompt: 'select_account',
      scope: ['openid', 'email', 'profile'],
      state,
    });
    const cookieOptions = {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      maxAge: 10 * 60 * 1000,
      path: '/api/auth/google/callback',
    };
    // portal:purpose[:return page]; the page is encoded, so the ':' split stays unambiguous
    res.cookie(googleStateCookie(state), [portal, purpose, ...(returnTo ? [encodeURIComponent(returnTo)] : [])].join(':'), cookieOptions);
    res.redirect(302, authUrl);
  } catch (err) {
    handleError(res, err);
  }
});

router.get('/google/callback', googleCallbackLimiter, async (req, res) => {
  const state = String(req.query.state || '');
  if (!GOOGLE_STATE_RE.test(state)) return googleStartOver(res);
  const cookieName = googleStateCookie(state);
  const cookie = cookieValue(req, cookieName);
  const cookieOptions = {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/api/auth/google/callback',
  };
  res.clearCookie(cookieName, cookieOptions);
  const [portal, purpose, encodedReturn = ''] = cookie.split(':');
  if (!['customer', 'staff'].includes(portal) || !['signin', 'verify'].includes(purpose)) {
    return googleStartOver(res);
  }

  let deliver = null; // answers the page the way it asked: back to its address, or to its popup
  try {
    const config = await googleOAuthConfig(portal);
    const appOrigin = new URL(process.env.CLIENT_URL || config.callbackUrl).origin;
    let returnTo = '';
    if (encodedReturn) {
      try { returnTo = googleReturnUrl(decodeURIComponent(encodedReturn), config); } catch (err) { returnTo = ''; }
      if (!returnTo) return googleStartOver(res);
    }
    deliver = (message) => {
      const result = { type: 'google-auth-result', state, ...message };
      return returnTo ? googleRedirectResult(res, returnTo, result) : googlePopupResult(res, appOrigin, result);
    };
    if (req.query.error) return deliver({ error: 'Google sign-in was cancelled or denied.' });
    if (!req.query.code || !config.clientId || !config.clientSecret || !config.callbackUrl) {
      return deliver({ error: 'Google sign-in could not be completed. Check the integration settings and try again.' });
    }
    const client = new OAuth2Client(config.clientId, config.clientSecret, config.callbackUrl);
    let tokens;
    try {
      ({ tokens } = await client.getToken({ code: String(req.query.code), redirect_uri: config.callbackUrl }));
    } catch (err) {
      console.warn('Google sign-in: Google did not accept the sign-in code:', err.message);
      return deliver({ error: 'Google sign-in could not be completed. Please try again.' });
    }
    let google;
    try {
      google = await verifyGoogleIdToken(tokens.id_token, portal);
    } catch (err) {
      auditSecurityEvent(req, { action: portal === 'staff' ? 'Failed admin Google sign-in' : 'Failed Google sign-in', detail: err.message, statusCode: err.status || 401 });
      return deliver({ error: err.message });
    }
    if (purpose === 'verify') {
      return deliver({ verified: true, email: google.email });
    }

    if (portal === 'staff') {
      const user = await User.findOne({ email: google.email });
      if (!user || !['staff', 'admin'].includes(user.role)) {
        auditSecurityEvent(req, { action: 'Denied admin Google sign-in', user, detail: 'No staff account for this Google email', statusCode: 403 });
        return deliver({ error: `${google.email} is not a staff or admin account here.` });
      }
      if (!user.isActive) {
        auditSecurityEvent(req, { action: 'Denied admin Google sign-in', user, detail: 'Account deactivated', statusCode: 401 });
        return deliver({ error: 'This account has been deactivated. Please contact the facility.' });
      }
      auditSecurityEvent(req, { action: `${user.role === 'staff' ? 'Staff' : 'Admin'} signed in with Google`, user });
      const token = await sessions.start(req, user, { portal: 'admin', method: 'google' });
      return deliver({ token, user: userPayload(user) });
    }

    let user = await User.findOne({ email: google.email });
    let created = false;
    if (!user) {
      user = await User.create({
        firstName: google.firstName, lastName: google.lastName, email: google.email,
        password: crypto.randomBytes(24).toString('base64url') + 'aA1!',
      });
      created = true;
    }
    if (!user.isActive) {
      auditSecurityEvent(req, { action: 'Denied Google sign-in', user, detail: 'Account deactivated', statusCode: 401 });
      return deliver({ error: 'This account has been deactivated. Please contact the facility.' });
    }
    auditSecurityEvent(req, { action: created ? 'Customer signed up with Google' : 'Customer signed in with Google', user });
    const token = await sessions.start(req, user, { method: 'google' });
    return deliver({ token, user: userPayload(user) });
  } catch (err) {
    if (!deliver || res.headersSent) return handleError(res, err);
    console.error('Google sign-in failed:', err);
    return deliver({ error: 'Google sign-in could not be completed. Please try again.' });
  }
});

/** UF-101 User Registration - POST /api/auth/register (always creates a customer) */
router.post('/register', async (req, res) => {
  try {
    const human = await verifyTurnstile(req.body.captchaToken, req.ip);
    if (!human.ok) return res.status(400).json({ success: false, message: human.message });
    const { firstName, lastName, email, phone, password } = req.body;
    if (!firstName || !lastName || !email || !password) {
      return res.status(400).json({ success: false, message: 'Please fill in all required fields' });
    }
    const existing = await User.findOne({ email: String(email).toLowerCase() });
    if (existing) {
      return res.status(400).json({ success: false, message: 'An account with this email already exists' });
    }
    const user = await User.create({ firstName, lastName, email, phone, password });
    res.status(201).json({ success: true, token: await sessions.start(req, user, { method: 'signup' }), user: userPayload(user) });
  } catch (err) {
    handleError(res, err);
  }
});

/** UF-102 User Login - POST /api/auth/login */
router.post('/login', async (req, res) => {
  try {
    const human = await verifyTurnstile(req.body.captchaToken, req.ip);
    if (!human.ok) return res.status(400).json({ success: false, message: human.message });
    const result = await L.checkCredentials(req.body.email, req.body.password);
    if (result.code) {
      if (result.reason) L.recordAttempt(req, { portal: 'customer', success: false, reason: result.reason, user: result.user, email: req.body.email });
      auditSecurityEvent(req, { action: 'Failed customer sign-in', user: result.user, detail: result.reason || '', statusCode: result.code });
      return res.status(result.code).json({ success: false, message: result.message });
    }
    const { user } = result;
    await L.registerSuccess(user, req);
    L.recordAttempt(req, { portal: 'customer', success: true, reason: 'ok', user });
    auditSecurityEvent(req, { action: 'Customer signed in', user });
    res.json({ success: true, token: await sessions.start(req, user), user: userPayload(user) });
  } catch (err) {
    handleError(res, err);
  }
});

/** AF-101 Admin Login - POST /api/auth/admin-login (staff and admin accounts only) */
router.post('/admin-login', async (req, res) => {
  try {
    const human = await verifyTurnstile(req.body.captchaToken, req.ip); // Cloudflare Turnstile, when set up
    if (!human.ok) return res.status(400).json({ success: false, message: human.message });
    const result = await L.checkCredentials(req.body.email, req.body.password);
    if (result.code) {
      if (result.reason) L.recordAttempt(req, { portal: 'admin', success: false, reason: result.reason, user: result.user, email: req.body.email });
      auditSecurityEvent(req, { action: 'Failed admin sign-in', user: result.user, detail: result.reason || '', statusCode: result.code });
      return res.status(result.code).json({ success: false, message: result.message });
    }
    const { user } = result;
    if (!['staff', 'admin'].includes(user.role)) {
      L.recordAttempt(req, { portal: 'admin', success: false, reason: 'no_admin_access', user });
      auditSecurityEvent(req, { action: 'Denied admin sign-in', user, detail: 'Account lacks staff access', statusCode: 403 });
      return res.status(403).json({ success: false, message: 'This account does not have admin access' });
    }
    await L.registerSuccess(user, req);
    L.recordAttempt(req, { portal: 'admin', success: true, reason: 'ok', user });
    auditSecurityEvent(req, { action: `${user.role === 'staff' ? 'Staff' : 'Admin'} signed in`, user }); // SF-135: in the activity log
    res.json({ success: true, token: await sessions.start(req, user, { portal: 'admin' }), user: userPayload(user) });
  } catch (err) {
    handleError(res, err);
  }
});

/**
 * Admin sign-in with Google - POST /api/auth/admin-google   body: { credential }
 * Only for existing, active staff/admin accounts whose email matches the verified Google email.
 * It never creates accounts: admins still add staff under People -> Staff.
 */
router.post('/admin-google', async (req, res) => {
  try {
    let google;
    try {
      google = await verifyGoogleIdToken(req.body.credential, 'staff'); // GOOGLE_CLIENT_ID
    } catch (err) {
      auditSecurityEvent(req, { action: 'Failed admin Google sign-in', detail: err.message, statusCode: err.status || 401 });
      return res.status(err.status || 401).json({ success: false, message: err.message });
    }
    const user = await User.findOne({ email: google.email });
    if (!user || !['staff', 'admin'].includes(user.role)) {
      auditSecurityEvent(req, { action: 'Denied admin Google sign-in', user, detail: "No staff account for this Google email", statusCode: 403 });
      return res.status(403).json({ success: false, message: `${google.email} is not a staff or admin account here` });
    }
    if (!user.isActive) {
      auditSecurityEvent(req, { action: 'Denied admin Google sign-in', user, detail: 'Account deactivated', statusCode: 401 });
      return res.status(401).json({ success: false, message: 'This account has been deactivated. Please contact the facility.' });
    }
    auditSecurityEvent(req, { action: `${user.role === 'staff' ? 'Staff' : 'Admin'} signed in with Google`, user });
    res.json({ success: true, token: await sessions.start(req, user, { portal: 'admin', method: 'google' }), user: userPayload(user) });
  } catch (err) {
    handleError(res, err);
  }
});

/**
 * Customer sign-in / sign-up with Google - POST /api/auth/google   body: { credential }
 * Signs in the account with that (Google-verified) email, or creates a customer account for it.
 * The session it returns is a normal customer session: it never opens the admin console.
 */
router.post('/google', async (req, res) => {
  try {
    let google;
    try {
      google = await verifyGoogleIdToken(req.body.credential, 'customer'); // CUSTOM_GOOGLE_CLIENT_ID, or GOOGLE_CLIENT_ID
    } catch (err) {
      auditSecurityEvent(req, { action: 'Failed Google sign-in', detail: err.message, statusCode: err.status || 401 });
      return res.status(err.status || 401).json({ success: false, message: err.message });
    }
    let user = await User.findOne({ email: google.email });
    let created = false;
    if (!user) {
      // random password: the customer signs in with Google, or sets one later with "Forgot password"
      user = await User.create({
        firstName: google.firstName, lastName: google.lastName, email: google.email,
        password: crypto.randomBytes(24).toString('base64url') + 'aA1!',
      });
      created = true;
    }
    if (!user.isActive) {
      auditSecurityEvent(req, { action: 'Denied Google sign-in', user, detail: 'Account deactivated', statusCode: 401 });
      return res.status(401).json({ success: false, message: 'This account has been deactivated. Please contact the facility.' });
    }
    auditSecurityEvent(req, { action: created ? 'Customer signed up with Google' : 'Customer signed in with Google', user });
    res.status(created ? 201 : 200).json({ success: true, created, token: await sessions.start(req, user, { method: 'google' }), user: userPayload(user) });
  } catch (err) {
    handleError(res, err);
  }
});

/**
 * AF-144 Logout - POST /api/auth/logout: ends this session on the server, so its token stops working at once
 * (not just removed from the browser). Customers and staff alike.
 */
router.post('/logout', protect, async (req, res) => {
  try {
    await sessions.endOne(req.sessionId, { reason: 'Signed out' });
    // SF-135 / SF-137: signing out is part of the activity log too
    auditSecurityEvent(req, { action: `${req.user.role === 'user' ? 'Customer' : req.user.role === 'staff' ? 'Staff' : 'Admin'} signed out`, user: req.user });
    res.json({ success: true, message: 'Signed out' });
  } catch (err) {
    handleError(res, err);
  }
});

/** UF-103 Forgot Password - POST /api/auth/forgot-password */
router.post('/forgot-password', async (req, res) => {
  try {
    const human = await verifyTurnstile(req.body.captchaToken, req.ip);
    if (!human.ok) return res.status(400).json({ success: false, message: human.message });
    const { email } = req.body;
    const user = await User.findOne({ email: email ? String(email).toLowerCase() : null });

    if (!user) {
      return res.json({ success: true, message: 'If that email exists, a reset link has been sent' });
    }

    const resetToken = user.getResetPasswordToken();
    await user.save({ validateBeforeSave: false });
    const resetUrl = `${process.env.CLIENT_URL}/reset-password.html?token=${resetToken}`;

    try {
      await sendEmail({
        to: user.email,
        subject: "MAKI's PickleBall Court - Password Reset",
        html: `<p>Hi ${user.firstName},</p>
               <p>You requested a password reset. This link expires in 30 minutes:</p>
               <p><a href="${resetUrl}">${resetUrl}</a></p>
               <p>If you didn't request this, you can ignore this email.</p>`,
      });
    } catch (emailErr) {
      user.resetPasswordToken = undefined;
      user.resetPasswordExpire = undefined;
      await user.save({ validateBeforeSave: false });
      return res.status(500).json({ success: false, message: 'Email could not be sent' });
    }

    auditSecurityEvent(req, { action: 'Password reset email sent', user });
    res.json({ success: true, message: 'If that email exists, a reset link has been sent' });
  } catch (err) {
    handleError(res, err);
  }
});

/** UF-104 Password Reset - PUT /api/auth/reset-password/:resettoken */
router.put('/reset-password/:resettoken', async (req, res) => {
  try {
    const { password } = req.body;
    if (!password || password.length < 8) {
      return res.status(400).json({ success: false, message: 'Password must be at least 8 characters' });
    }
    const hashedToken = crypto.createHash('sha256').update(req.params.resettoken).digest('hex');
    const user = await User.findOne({
      resetPasswordToken: hashedToken,
      resetPasswordExpire: { $gt: Date.now() },
    }).select('+password +resetPasswordToken +resetPasswordExpire');

    if (!user) {
      return res.status(400).json({ success: false, message: 'Reset link is invalid or has expired' });
    }

    user.password = password;
    user.resetPasswordToken = undefined;
    user.resetPasswordExpire = undefined;
    await user.save();
    await L.unlock(user._id); // proving email ownership unlocks a locked account

    auditSecurityEvent(req, { action: 'Password reset completed', user });
    // the new password ended every older session (models/User.js); this device gets a new one
    res.json({ success: true, message: 'Password reset successful', token: await sessions.start(req, user, { method: 'reset' }) });
  } catch (err) {
    handleError(res, err);
  }
});

module.exports = router;