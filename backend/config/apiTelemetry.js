const DEFAULT_RETENTION_DAYS = 15;
const RETENTION_OPTIONS = Object.freeze([7, 15, 30]);

const ENDPOINTS = Object.freeze([
  '/me',
  '/courts',
  '/courts/:id/availability',
  '/bookings',
  '/bookings/:reference',
  '/check-ins',
  '/other',
]);

let retentionDays = DEFAULT_RETENTION_DAYS;

function getRetentionDays() {
  return retentionDays;
}

function setRetentionDays(days) {
  if (!RETENTION_OPTIONS.includes(days)) throw new RangeError('Unsupported API telemetry retention period');
  retentionDays = days;
}

module.exports = {
  DEFAULT_RETENTION_DAYS,
  RETENTION_OPTIONS,
  ENDPOINTS,
  getRetentionDays,
  setRetentionDays,
};
