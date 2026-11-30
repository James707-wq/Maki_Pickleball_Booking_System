const mongoose = require('mongoose');
const { ENDPOINTS } = require('../config/apiTelemetry');

const ApiRequestLogSchema = new mongoose.Schema(
  {
    method: { type: String, enum: ['GET', 'POST', 'OTHER'], required: true },
    endpoint: { type: String, enum: ENDPOINTS, required: true },
    statusCode: { type: Number, required: true, min: 100, max: 599 },
    durationMs: { type: Number, required: true, min: 0 },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

ApiRequestLogSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
ApiRequestLogSchema.index({ createdAt: -1, endpoint: 1 });

module.exports = mongoose.model('ApiRequestLog', ApiRequestLogSchema);
