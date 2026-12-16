const mongoose = require('mongoose');

// One row per SMS that passed every consent check and was handed to the provider.
// The partial unique index on dedupeSlot is what stops duplicate notifications.
const smsMessageLogSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  phoneE164: { type: String, required: true },
  program: { type: String, required: true, default: 'BOOKING' },
  kind: { type: String, enum: ['notification', 'confirmation'], required: true },
  category: { type: String },
  status: { type: String, enum: ['pending', 'sent', 'failed'], required: true },
  failureReason: { type: String },
  providerMessageId: { type: String },
  dedupeSlot: { type: String },
  createdAt: { type: Date, default: Date.now, expires: 60 * 60 * 24 * 400 }
});

smsMessageLogSchema.index(
  { dedupeSlot: 1 },
  { unique: true, partialFilterExpression: { dedupeSlot: { $type: 'string' } } }
);

module.exports = mongoose.model('SmsMessageLog', smsMessageLogSchema);
