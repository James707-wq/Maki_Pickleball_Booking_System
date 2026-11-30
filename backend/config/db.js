const mongoose = require('mongoose');
const dns = require('dns');
// Some Wi-Fi routers/ISPs refuse the SRV lookup that "mongodb+srv://" needs.
// Use public DNS servers for these lookups so Atlas can be found.
dns.setServers(['8.8.8.8', '1.1.1.1']);
const Booking = require('../models/Booking');
const ApiRequestLog = require('../models/ApiRequestLog');
const Settings = require('../models/Settings');
const {
  RETENTION_OPTIONS,
  setRetentionDays,
} = require('./apiTelemetry');

const connectDB = async () => {
  try {
    const conn = await mongoose.connect(process.env.MONGO_URI);
    console.log(`MongoDB connected: ${conn.connection.host}`);
  } catch (err) {
    console.error(`MongoDB connection error: ${err.message}`);
    process.exit(1);
  }

  // Double-booking protection lives in a unique index. If it could not be built
  // (old conflicting index, duplicate data, unsupported server) say so loudly.
  try {
    await Booking.init();
    const indexes = await Booking.collection.indexes();
    if (!indexes.some((i) => i.name === 'unique_active_slot')) {
      throw new Error('index "unique_active_slot" is missing');
    }
  } catch (err) {
    console.error(
      '\n*** WARNING: booking slot index is not active (' + err.message + ').\n' +
      '*** Two people could book the same slot at the same moment.\n' +
      '*** Fix: in mongosh run  db.bookings.dropIndexes()  and restart the server,\n' +
      '*** or drop the bookings collection if it only holds test data.\n'
    );
  }

  try {
    const settings = await Settings.get();
    const retentionDays = settings.apiTelemetry && settings.apiTelemetry.retentionDays;
    if (!RETENTION_OPTIONS.includes(retentionDays)) throw new Error('API telemetry retention is not a supported value');
    setRetentionDays(retentionDays);

    let indexes = [];
    try {
      indexes = await ApiRequestLog.collection.indexes();
    } catch (err) {
      if (err.code !== 26 && err.codeName !== 'NamespaceNotFound') throw err;
    }
    const oldTtl = indexes.find((i) => i.key.createdAt === 1 && i.expireAfterSeconds !== undefined);
    if (oldTtl) await ApiRequestLog.collection.dropIndex(oldTtl.name);

    await ApiRequestLog.init();
    await ApiRequestLog.updateMany(
      { $or: [{ expiresAt: { $exists: false } }, { expiresAt: null }] },
      [{ $set: { expiresAt: { $add: ['$createdAt', retentionDays * 864e5] } } }]
    );
    indexes = await ApiRequestLog.collection.indexes();
    if (!indexes.some((i) => i.key.expiresAt === 1 && i.expireAfterSeconds === 0)) throw new Error('the request-log TTL index is missing');
  } catch (err) {
    console.error(
      '\n*** API request telemetry cannot start with the configured retention and expiry index (' + err.message + ').\n' +
      '*** Fix the database index permissions or inspect the API request-log indexes, then restart.\n'
    );
    process.exit(1);
  }
};

module.exports = connectDB;
