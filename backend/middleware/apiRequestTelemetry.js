const ApiRequestLog = require('../models/ApiRequestLog');
const { ENDPOINTS, getRetentionDays } = require('../config/apiTelemetry');

function normalizedEndpoint(method, path) {
  const cleanPath = String(path || '').split('?')[0].replace(/\/+$/, '') || '/';
  if (method === 'GET' && cleanPath === '/me') return '/me';
  if (method === 'GET' && cleanPath === '/courts') return '/courts';
  if (method === 'GET' && /^\/courts\/[^/]+\/availability$/.test(cleanPath)) return '/courts/:id/availability';
  if (method === 'GET' && cleanPath === '/bookings') return '/bookings';
  if (method === 'GET' && /^\/bookings\/[^/]+$/.test(cleanPath)) return '/bookings/:reference';
  if (method === 'POST' && cleanPath === '/check-ins') return '/check-ins';
  return '/other';
}

function captureApiRequest(req, res, next) {
  const createdAt = new Date();
  const startedAt = process.hrtime.bigint();
  const method = ['GET', 'POST'].includes(req.method) ? req.method : 'OTHER';
  const endpoint = normalizedEndpoint(method, req.path);
  const expiresAt = new Date(createdAt.getTime() + getRetentionDays() * 864e5);

  res.once('finish', () => {
    const durationMs = Math.max(0, Math.round(Number(process.hrtime.bigint() - startedAt) / 1e6));
    const record = { createdAt, method, endpoint, statusCode: res.statusCode, durationMs, expiresAt };
    Promise.resolve()
      .then(() => ApiRequestLog.create(record))
      .catch((err) => console.error('API request telemetry write failed:', err.message));
  });

  next();
}

module.exports = { captureApiRequest, normalizedEndpoint, ENDPOINTS };
