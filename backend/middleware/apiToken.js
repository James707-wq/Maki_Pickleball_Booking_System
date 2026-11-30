/**
 * Validates bearer API tokens and enforces their shared, database-backed request limits.
 * The counter lives on each token document so all server instances use the same fixed window.
 */
const ApiToken = require('../models/ApiToken');
const {
  hashToken, TOKEN_RE, SCOPES, WINDOWS, isValidRecord, day, windowStartMs,
} = require('../utils/apiTokens');

const fail = (res, status, code, message) => res.status(status).json({ success: false, code, message });
const plainIp = (ip) => String(ip || '').replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');
const human = (s) => (s < 60 ? `${s} second${s === 1 ? '' : 's'}` : s < 3600 ? `${Math.ceil(s / 60)} minutes` : `${Math.ceil(s / 3600)} hours`);

function tokenStatusFailure(token, now) {
  if (!token) return { status: 401, code: 'TOKEN_INVALID', message: 'This API token is not valid' };
  if (token.revokedAt) return { status: 401, code: 'TOKEN_REVOKED', message: `This API token was revoked on ${day(token.revokedAt)}` };
  if (token.expiresAt && new Date(token.expiresAt) <= now) {
    return { status: 401, code: 'TOKEN_EXPIRED', message: `This API token expired on ${day(token.expiresAt)}` };
  }
  return null;
}

/** Recognises "Authorization: Bearer mkp_..." and puts the validated record on req.apiToken. */
async function apiTokenAuth(req, res, next) {
  try {
    // the scheme name is case-insensitive (RFC 9110): "Bearer", "bearer" and "BEARER" all work
    const m = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || '').trim());
    const raw = m ? m[1].trim() : '';
    if (!raw) return fail(res, 401, 'TOKEN_MISSING', 'Send an API token in the Authorization header: Bearer mkp_...');
    const token = TOKEN_RE.test(raw) ? await ApiToken.findOne({ hash: hashToken(raw) }) : null;
    const statusFailure = tokenStatusFailure(token, new Date());
    if (statusFailure) return fail(res, statusFailure.status, statusFailure.code, statusFailure.message);
    if (!isValidRecord(token)) return fail(res, 401, 'TOKEN_INVALID', 'This API token record is not valid');

    req.apiToken = token;
    if (!token.lastUsedAt || Date.now() - token.lastUsedAt.getTime() > 60e3) {
      ApiToken.updateOne({ _id: token._id }, { $set: { lastUsedAt: new Date(), lastUsedIp: plainIp(req.ip) } })
        .catch((err) => console.error('API token last-used update failed:', err.message));
    }
    next();
  } catch (err) {
    next(err);
  }
}

/** Only for tokens that were given `scope`. */
const requireScope = (scope) => (req, res, next) => {
  if (req.apiToken.scopes.includes(scope)) return next();
  return fail(res, 403, 'TOKEN_SCOPE', `This API token may not ${SCOPES[scope].can}. An admin can make a token that may (${scope}).`);
};

function usageFor(token, count, windowStart, now) {
  const limit = token.rateLimit.limit;
  const window = token.rateLimit.window;
  const windowSeconds = WINDOWS[window];
  const resetAt = new Date(windowStart.getTime() + windowSeconds * 1000);
  return {
    limit,
    window,
    windowSeconds,
    used: count,
    remaining: Math.max(0, limit - count),
    percentage: Math.min(100, Math.round((count / limit) * 100)),
    resetsAt: resetAt,
    retryAfter: Math.max(1, Math.ceil((resetAt.getTime() - now.getTime()) / 1000)),
  };
}

async function incrementUsage(token, now) {
  let current = token;
  for (let attempt = 0; attempt < 2; attempt++) {
    const window = current.rateLimit.window;
    const limit = current.rateLimit.limit;
    const windowStart = new Date(windowStartMs(window, now.getTime()));
    const updated = await ApiToken.findOneAndUpdate(
      {
        _id: current._id,
        revokedAt: null,
        'rateLimit.limit': limit,
        'rateLimit.window': window,
        $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
      },
      [{
        $set: {
          rateUsage: {
            window,
            windowStart,
            count: {
              $cond: [
                {
                  $and: [
                    { $eq: ['$rateUsage.window', window] },
                    { $eq: ['$rateUsage.windowStart', windowStart] },
                  ],
                },
                { $add: [{ $ifNull: ['$rateUsage.count', 0] }, 1] },
                1,
              ],
            },
          },
        },
      }],
      { new: true, timestamps: false }
    );
    if (updated) {
      const count = Number(updated.rateUsage && updated.rateUsage.count) || 0;
      return { usage: usageFor(updated, count, windowStart, now), token: updated };
    }

    const latest = await ApiToken.findById(current._id);
    const statusFailure = tokenStatusFailure(latest, now);
    if (statusFailure) return { error: statusFailure };
    if (!isValidRecord(latest)) return { error: { status: 401, code: 'TOKEN_INVALID', message: 'This API token record is not valid' } };
    current = latest;
  }
  return { error: { status: 409, code: 'TOKEN_CHANGED', message: 'This API token changed during the request. Try again.' } };
}

/** Atomically counts requests in MongoDB, shared by every server instance. */
function createTokenRateLimit({ now = () => Date.now() } = {}) {
  return async function tokenRateLimit(req, res, next) {
    try {
      const countedAt = new Date(now());
      const result = await incrementUsage(req.apiToken, countedAt);
      if (result.error) {
        const { status, code, message } = result.error;
        return fail(res, status, code, message);
      }

      req.apiToken = result.token;
      req.apiRateUsage = result.usage;
      const usage = result.usage;
      res.set({
        // The app-wide limiter in front (rateLimits.js) already wrote the combined RateLimit header with its own,
        // per-address numbers: replace it, so every rate-limit header a client reads describes this token.
        RateLimit: `limit=${usage.limit}, remaining=${usage.remaining}, reset=${usage.retryAfter}`,
        'RateLimit-Limit': String(usage.limit),
        'RateLimit-Remaining': String(usage.remaining),
        'RateLimit-Reset': String(usage.retryAfter),
        'RateLimit-Policy': `${usage.limit};w=${usage.windowSeconds}`,
      });
      if (usage.used > usage.limit) {
        res.set('Retry-After', String(usage.retryAfter));
        return res.status(429).json({
          success: false,
          code: 'RATE_LIMITED',
          limit: 'token',
          retryAfter: usage.retryAfter,
          message: `API rate limit exceeded. This API key permits ${usage.limit} requests per ${usage.window}. Try again in ${human(usage.retryAfter)}.`,
        });
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}

const tokenRateLimit = createTokenRateLimit();

module.exports = { apiTokenAuth, requireScope, tokenRateLimit, createTokenRateLimit };
