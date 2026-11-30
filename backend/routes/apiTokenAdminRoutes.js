/**
 * Admin side of the API tokens (utils/apiTokens.js). Mounted inside adminRoutes, so every route already needs a signed-in
 * admin and writes are audit-logged.
 *   GET    /api/admin/api-tokens                 the tokens (never a token or its hash) and what the form needs
 *   POST   /api/admin/api-tokens/check           checks new settings, saves nothing (the form shows every problem)
 *   POST   /api/admin/api-tokens/verify          step 1: checks again, then the PIN, then sends a one-time code
 *   POST   /api/admin/api-tokens/verify/resend   a new code
 *   POST   /api/admin/api-tokens                 step 2: the code; makes the token and returns it this once
 *                                                (with { replaces: id } in steps 1 and check, it also revokes that token)
 *   POST   /api/admin/api-tokens/:id/rate-limit/verify  step 1: validates and confirms a limit change
 *   PUT    /api/admin/api-tokens/:id/rate-limit        step 2: applies the confirmed limit
 *   DELETE /api/admin/api-tokens/:id             revokes a token (it stops working at once)
 *   GET    /api/admin/api-requests/settings      current telemetry retention policy
 *   PUT    /api/admin/api-requests/settings      update retention and existing record expiries
 *   GET    /api/admin/api-requests/analytics     aggregate request telemetry (metadata only)
 *   GET    /api/admin/api-requests/activity      filtered request metadata
 */
const express = require('express');
const mongoose = require('mongoose');
const ApiToken = require('../models/ApiToken');
const ApiRequestLog = require('../models/ApiRequestLog');
const Settings = require('../models/Settings');
const { authorize } = require('../middleware/auth');
const handleError = require('../utils/handleError');
const twoStep = require('../utils/twoStep');
const T = require('../utils/apiTokens');
const C = require('../utils/concurrency');
const {
  DEFAULT_RETENTION_DAYS,
  RETENTION_OPTIONS,
  ENDPOINTS,
  getRetentionDays,
  setRetentionDays,
} = require('../config/apiTelemetry');

const router = express.Router();
const bad = (res, message, code = 400, extra = {}) => res.status(code).json({ success: false, message, ...extra });
const listText = (problems) => `${problems.join('. ')}.`;
const DAY_MS = 864e5;

const updateLogExpiry = (days) => ApiRequestLog.updateMany(
  {},
  [{ $set: { expiresAt: { $add: ['$createdAt', days * DAY_MS] } } }]
);

function manilaMidnight(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return null;
  const [year, month, day] = m.slice(1).map(Number);
  const utc = Date.UTC(year, month - 1, day);
  const date = new Date(utc);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return new Date(utc - 8 * 3600e3);
}

function activityRange(query, now) {
  const fromText = String(query.from || '');
  const toText = String(query.to || '');
  const fromDay = fromText ? manilaMidnight(fromText) : null;
  const toDay = toText ? manilaMidnight(toText) : null;
  if ((fromText && !fromDay) || (toText && !toDay)) return { error: 'from and to must be real dates in YYYY-MM-DD format' };
  if (toDay && toDay > now) return { error: 'to cannot be a future date' };

  let start = fromDay || new Date(now.getTime() - 7 * DAY_MS);
  let end = toDay ? new Date(toDay.getTime() + DAY_MS) : now;
  if (end > now) end = now;
  if (start >= now || start >= end) return { error: 'The date range must include a past time' };
  const retentionDays = getRetentionDays();
  if (start < new Date(now.getTime() - retentionDays * DAY_MS)) return { error: `Choose a range within the ${retentionDays}-day retention period` };
  if (end.getTime() - start.getTime() > retentionDays * DAY_MS) return { error: `Choose a range no longer than ${retentionDays} days` };
  return { start, end };
}

router.get('/api-tokens', authorize('settings'), async (req, res) => {
  try {
    const tokens = await ApiToken.find().sort({ createdAt: -1 }).lean();
    const now = new Date();
    const order = { active: 0, invalid: 1, expired: 2, revoked: 3 };
    res.json({
      success: true,
      tokens: tokens.map((t) => T.view(t, now)).sort((a, b) => order[a.status] - order[b.status]),
      scopes: T.scopeList,
      windows: Object.keys(T.WINDOWS),
      defaultRateLimit: T.DEFAULT_RATE_LIMIT,
      defaultRateWindow: T.DEFAULT_RATE_WINDOW,
      expiryDays: T.EXPIRY_DAYS,
      apiLimit: T.apiLimitNow(),
      maxActive: T.MAX_ACTIVE,
      baseUrl: `${req.protocol}://${req.get('host')}/api/v1`,
      security: await twoStep.summary(req.user),
    });
  } catch (err) { handleError(res, err); }
});

/**
 * The active token a new one replaces (body.replaces: its id): { token: null } when none was asked for,
 * { token } when it can be replaced, or { error } when it can't (gone, revoked or expired).
 */
async function replacedToken(id, now = new Date()) {
  if (!id) return { token: null };
  const t = mongoose.isValidObjectId(id) ? await ApiToken.findById(id).lean() : null;
  if (!t) return { error: 'The token to replace was not found' };
  if (t.revokedAt || (t.expiresAt && new Date(t.expiresAt) <= now)) {
    return { error: `"${t.name}" is no longer active, so there is nothing to replace. Make a new token instead` };
  }
  return { token: t };
}

/** The settings checked (the same way for the check, step 1 and their summary), with the token they replace. */
async function checkAsked(body) {
  const old = await replacedToken(body && body.replaces);
  const r = await T.checkSettings(body, { replaces: old.token ? old.token._id : null });
  const problems = [...(old.error ? [old.error] : []), ...(r.problems || [])];
  if (problems.length) return { problems };
  return { settings: r.settings, old: old.token, what: T.describe(r.settings, { replacing: old.token ? old.token.name : '' }) };
}

/** Validated before saving: every problem at once, nothing written. */
router.post('/api-tokens/check', authorize('settings'), async (req, res) => {
  try {
    res.locals.noAudit = true; // only a check: nothing changes
    const r = await checkAsked(req.body);
    res.json({ success: true, ok: !r.problems, problems: r.problems || [], summary: r.what || '' });
  } catch (err) { handleError(res, err); }
});

router.post('/api-tokens/verify', authorize('settings'), async (req, res) => {
  try {
    const r = await checkAsked(req.body);
    if (r.problems) return bad(res, listText(r.problems), 400, { problems: r.problems });
    const pin = await twoStep.checkPin(req, req.body.pin);
    if (!pin.ok) return twoStep.reply(res, pin);
    const { what } = r;
    const payload = {
      token: { ...r.settings, expiresAt: r.settings.expiresAt ? r.settings.expiresAt.toISOString() : null },
      replaces: r.old ? { id: String(r.old._id), name: r.old.name } : null,
    };
    const ch = await twoStep.startChallenge(req, 'api-token', payload, what);
    if (!ch.ok) return twoStep.reply(res, ch);
    res.locals.auditDetail = `${what}; code sent to ${ch.sentTo.map((s) => s.label).join(', ')}`;
    res.json({ success: true, what, ...twoStep.challengeView(ch.challenge, ch.sentTo) });
  } catch (err) { handleError(res, err); }
});

router.post('/api-tokens/verify/resend', authorize('settings'), async (req, res) => {
  try {
    const r = await twoStep.resendChallenge(req, 'api-token', req.body.challengeId);
    if (!r.ok) return twoStep.reply(res, r);
    res.json({ success: true, ...twoStep.challengeView(r.challenge, r.sentTo) });
  } catch (err) { handleError(res, err); }
});

/**
 * Step 2: makes exactly the token checked in step 1, if nothing clashes with it now. The token is in this answer only.
 * A replacement first makes the new token, then revokes the old one, so the system using it is never left without one.
 */
router.post('/api-tokens', authorize('settings'), async (req, res) => {
  try {
    if (!req.body.challengeId) return bad(res, 'Making an API token needs your security PIN and a one-time code. Reload the page and try again.', 428);
    const r = await twoStep.useChallenge(req, 'api-token', req.body.challengeId, req.body.otp);
    if (!r.ok) return twoStep.reply(res, r);
    const s = r.challenge.payload && r.challenge.payload.token;
    if (!s || !s.name) return bad(res, 'Nothing to make');
    const replaces = (r.challenge.payload && r.challenge.payload.replaces) || null;
    const settings = { name: s.name, scopes: s.scopes, rateLimit: s.rateLimit, expiresAt: s.expiresAt ? new Date(s.expiresAt) : null };
    if (settings.expiresAt && settings.expiresAt <= new Date()) return bad(res, 'The expiry date has passed in the meantime. Start again.', 409);
    if (replaces) {
      const old = await replacedToken(replaces.id);
      if (old.error) return bad(res, `${old.error}. Nothing was made.`, 409);
    }
    const clash = await T.clashes(settings.name, new Date(), { except: replaces ? replaces.id : null });
    if (clash.length) return bad(res, `${listText(clash)} Nothing was made.`, 409);
    const { token, hash, prefix } = T.newToken();
    if (await ApiToken.exists({ hash })) return bad(res, 'A generated API key already exists. Start again; nothing was saved.', 409, { code: 'TOKEN_EXISTS' });
    const by = `${req.user.firstName} ${req.user.lastName}`.trim();
    const doc = await ApiToken.create({ ...settings, hash, prefix, createdBy: req.user._id, createdByName: by });
    let replaced = null;
    if (replaces) {
      // null: it was revoked by someone else a moment ago, which is what we wanted anyway
      await ApiToken.findOneAndUpdate({ _id: replaces.id, revokedAt: null }, { $set: { revokedAt: new Date(), revokedByName: by } });
      replaced = { id: replaces.id, name: replaces.name, revoked: true };
    }
    const what = r.challenge.what || T.describe(settings, { replacing: replaces ? replaces.name : '' });
    res.locals.auditDetail = `${what} (${prefix}..., confirmed with PIN and one-time code)`;
    const alertEmailed = twoStep.alertAdmins(req, what, replaces
      ? { title: 'API token replaced', did: 'replaced an API token' }
      : { title: 'API token created', did: 'created an API token' });
    res.status(201).json({ success: true, token, apiToken: T.view(doc), replaced, alertEmailed });
  } catch (err) {
    if (err && err.code === 11000 && err.keyPattern && err.keyPattern.hash) {
      return bad(res, 'This API key already exists. Start again; nothing was saved.', 409, { code: 'TOKEN_EXISTS' });
    }
    handleError(res, err);
  }
});

router.post('/api-tokens/:id/rate-limit/verify', authorize('settings'), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return bad(res, 'Token not found', 404);
    const token = await ApiToken.findById(req.params.id).lean();
    const now = new Date();
    if (!token) return bad(res, 'Token not found', 404);
    if (token.revokedAt) return bad(res, 'A revoked token cannot be changed', 409);
    if (token.expiresAt && token.expiresAt <= now) return bad(res, 'An expired token cannot be changed', 409);

    const checked = T.checkRateLimit(req.body && req.body.rateLimit);
    if (checked.problems) return bad(res, listText(checked.problems), 400, { problems: checked.problems });
    const pin = await twoStep.checkPin(req, req.body && req.body.pin);
    if (!pin.ok) return twoStep.reply(res, pin);

    const { limit, window } = checked.settings;
    const what = `Change API token "${token.name}" rate limit to ${limit} per ${window}`;
    const payload = { tokenId: String(token._id), rateLimit: checked.settings };
    const challenge = await twoStep.startChallenge(req, 'api-token-rate-limit', payload, what);
    if (!challenge.ok) return twoStep.reply(res, challenge);
    res.locals.auditDetail = `${what}; code sent to ${challenge.sentTo.map((item) => item.label).join(', ')}`;
    res.json({ success: true, what, ...twoStep.challengeView(challenge.challenge, challenge.sentTo) });
  } catch (err) { handleError(res, err); }
});

router.post('/api-tokens/:id/rate-limit/verify/resend', authorize('settings'), async (req, res) => {
  try {
    const result = await twoStep.resendChallenge(req, 'api-token-rate-limit', req.body && req.body.challengeId);
    if (!result.ok) return twoStep.reply(res, result);
    res.json({ success: true, ...twoStep.challengeView(result.challenge, result.sentTo) });
  } catch (err) { handleError(res, err); }
});

router.put('/api-tokens/:id/rate-limit', authorize('settings'), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return bad(res, 'Token not found', 404);
    if (!req.body || !req.body.challengeId) return bad(res, 'Changing an API token limit needs your security PIN and a one-time code. Start again.', 428);
    const result = await twoStep.useChallenge(req, 'api-token-rate-limit', req.body.challengeId, req.body.otp);
    if (!result.ok) return twoStep.reply(res, result);

    const payload = result.challenge.payload || {};
    if (payload.tokenId !== req.params.id) return bad(res, 'This confirmation is for a different API token. Start again.', 409);
    const checked = T.checkRateLimit(payload.rateLimit);
    if (checked.problems) return bad(res, `${listText(checked.problems)} Start again.`, 409, { problems: checked.problems });

    const token = await ApiToken.findOneAndUpdate(
      {
        _id: req.params.id,
        revokedAt: null,
        $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
      },
      { $set: { rateLimit: checked.settings } },
      { new: true }
    );
    if (!token) return bad(res, 'That token is no longer active. Nothing changed.', 409);
    const { limit, window } = checked.settings;
    res.locals.auditDetail = `Changed API token "${token.name}" rate limit to ${limit} per ${window} (confirmed with PIN and one-time code)`;
    const alertEmailed = twoStep.alertAdmins(req, res.locals.auditDetail, {
      title: 'API token rate limit changed',
      did: 'changed an API token rate limit',
    });
    res.json({ success: true, apiToken: T.view(token), alertEmailed });
  } catch (err) { handleError(res, err); }
});

router.delete('/api-tokens/:id', authorize('settings'), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return bad(res, 'Token not found', 404);
    const t = await ApiToken.findOneAndUpdate(
      { _id: req.params.id, revokedAt: null },
      { $set: { revokedAt: new Date(), revokedByName: `${req.user.firstName} ${req.user.lastName}`.trim() } },
      { new: true }
    );
    if (!t) return bad(res, 'That token is already revoked, or it does not exist', 409);
    res.locals.auditDetail = `Revoked API token "${t.name}" (${t.prefix}...)`;
    res.json({ success: true, apiToken: T.view(t) });
  } catch (err) { handleError(res, err); }
});

router.get('/api-requests/settings', authorize('settings'), async (req, res) => {
  try {
    const settings = await Settings.get();
    const retentionDays = settings.apiTelemetry && settings.apiTelemetry.retentionDays || DEFAULT_RETENTION_DAYS;
    res.json({
      success: true,
      retentionDays,
      retentionOptions: RETENTION_OPTIONS,
      writeTS: settings.writeTS || null,
    });
  } catch (err) { handleError(res, err); }
});

router.put('/api-requests/settings', authorize('settings'), async (req, res) => {
  const retentionDays = Number(req.body && req.body.retentionDays);
  if (!RETENTION_OPTIONS.includes(retentionDays)) return bad(res, `retentionDays must be one of ${RETENTION_OPTIONS.join(', ')}`);
  try {
    const settings = await Settings.get();
    C.assertFresh(req, settings, 'API telemetry settings');
    const previousDays = settings.apiTelemetry && settings.apiTelemetry.retentionDays || DEFAULT_RETENTION_DAYS;
    if (retentionDays === previousDays) {
      res.locals.noAudit = true;
      return res.json({ success: true, retentionDays, retentionOptions: RETENTION_OPTIONS, writeTS: settings.writeTS || null });
    }

    await updateLogExpiry(retentionDays);
    try {
      if (!settings.apiTelemetry) settings.apiTelemetry = { retentionDays: previousDays };
      settings.apiTelemetry.retentionDays = retentionDays;
      await settings.save();
    } catch (err) {
      try { await updateLogExpiry(previousDays); } catch (rollbackErr) {
        console.error('API telemetry retention rollback failed:', rollbackErr.message);
      }
      throw err;
    }
    setRetentionDays(retentionDays);
    res.locals.auditDetail = `API request telemetry retention changed from ${previousDays} to ${retentionDays} days`;
    res.json({ success: true, retentionDays, retentionOptions: RETENTION_OPTIONS, writeTS: settings.writeTS || null });
  } catch (err) { handleError(res, err); }
});

router.get('/api-requests/analytics', authorize('settings'), async (req, res) => {
  const days = Number(req.query.days || 7);
  const retentionDays = getRetentionDays();
  const periods = [...new Set([1, 7, ...RETENTION_OPTIONS.filter((value) => value <= retentionDays)])];
  if (!periods.includes(days)) return bad(res, `days must be one of ${periods.join(', ')}`);
  const to = new Date();
  const from = new Date(to.getTime() - days * DAY_MS);
  try {
    const [result = {}] = await ApiRequestLog.aggregate([
      { $match: { createdAt: { $gte: from, $lte: to } } },
      { $facet: {
        summary: [{
          $group: {
            _id: null,
            requests: { $sum: 1 },
            successful: { $sum: { $cond: [{ $and: [{ $gte: ['$statusCode', 200] }, { $lt: ['$statusCode', 400] }] }, 1, 0] } },
            averageDurationMs: { $avg: '$durationMs' },
          },
        }],
        daily: [
          { $group: {
            _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'Asia/Manila' } },
            requests: { $sum: 1 },
            successful: { $sum: { $cond: [{ $and: [{ $gte: ['$statusCode', 200] }, { $lt: ['$statusCode', 400] }] }, 1, 0] } },
          } },
          { $sort: { _id: 1 } },
        ],
        statuses: [
          { $group: { _id: '$statusCode', requests: { $sum: 1 } } },
          { $sort: { _id: 1 } },
        ],
        endpoints: [
          { $group: { _id: '$endpoint', requests: { $sum: 1 } } },
          { $sort: { requests: -1, _id: 1 } },
        ],
      } },
    ]);
    const summary = result.summary && result.summary[0] ? result.summary[0] : { requests: 0, successful: 0, averageDurationMs: 0 };
    const requests = summary.requests || 0;
    res.json({
      success: true,
      days,
      retentionDays,
      from,
      to,
      metrics: {
        requests,
        successRate: requests ? Math.round((summary.successful / requests) * 1000) / 10 : 0,
        averageDurationMs: Math.round(summary.averageDurationMs || 0),
        mostUsedEndpoint: result.endpoints && result.endpoints.length ? result.endpoints[0]._id : null,
      },
      daily: (result.daily || []).map((item) => ({ date: item._id, requests: item.requests, successful: item.successful })),
      statuses: (result.statuses || []).map((item) => ({ statusCode: item._id, requests: item.requests })),
      endpoints: (result.endpoints || []).map((item) => ({ endpoint: item._id, requests: item.requests })),
    });
  } catch (err) { handleError(res, err); }
});

router.get('/api-requests/activity', authorize('settings'), async (req, res) => {
  const now = new Date();
  const range = activityRange(req.query, now);
  if (range.error) return bad(res, range.error);

  const method = String(req.query.method || '');
  if (method && !['GET', 'POST', 'OTHER'].includes(method)) return bad(res, 'method must be GET, POST, or OTHER');
  const status = String(req.query.status || '');
  if (status && !['success', 'client_error', 'server_error'].includes(status)) return bad(res, 'status must be success, client_error, or server_error');
  const endpoint = String(req.query.endpoint || '');
  if (endpoint && !ENDPOINTS.includes(endpoint)) return bad(res, 'endpoint is not a known API route');
  const search = String(req.query.q || '').trim().toLowerCase();
  if (search.length > 80) return bad(res, 'q must be 80 characters or fewer');

  const page = Number(req.query.page || 1);
  const limit = Number(req.query.limit || 50);
  if (!Number.isInteger(page) || page < 1 || page > 100000) return bad(res, 'page must be a whole number from 1 to 100000');
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return bad(res, 'limit must be a whole number from 1 to 100');

  const filter = { createdAt: { $gte: range.start, $lt: range.end } };
  if (method) filter.method = method;
  if (endpoint && search && !endpoint.toLowerCase().includes(search)) filter.endpoint = { $in: [] };
  else if (endpoint) filter.endpoint = endpoint;
  else if (search) filter.endpoint = { $in: ENDPOINTS.filter((item) => item.toLowerCase().includes(search)) };
  if (status === 'success') filter.statusCode = { $gte: 200, $lt: 400 };
  if (status === 'client_error') filter.statusCode = { $gte: 400, $lt: 500 };
  if (status === 'server_error') filter.statusCode = { $gte: 500, $lt: 600 };

  try {
    const [total, requests] = await Promise.all([
      ApiRequestLog.countDocuments(filter),
      ApiRequestLog.find(filter).select('createdAt method endpoint statusCode durationMs')
        .sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    ]);
    res.json({
      success: true,
      retentionDays: getRetentionDays(),
      from: range.start,
      to: range.end,
      page,
      pages: Math.max(1, Math.ceil(total / limit)),
      total,
      requests,
    });
  } catch (err) { handleError(res, err); }
});

module.exports = router;
