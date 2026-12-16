const mongoose = require('mongoose');

// Append-only audit trail of every SMS consent change. Records can be created and read,
// never edited or deleted through Mongoose.
const smsConsentEventSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  phoneE164: { type: String, required: true, index: true },
  program: { type: String, required: true, default: 'BOOKING' },
  type: {
    type: String,
    required: true,
    enum: [
      'opt_in',
      'opt_out',
      'provider_opt_out',
      'provider_opt_in',
      'phone_changed',
      'confirmation_sent'
    ]
  },
  source: { type: String, required: true },
  languageVersion: { type: String },
  // Exact wording shown to the user, stored on opt_in events
  consentText: { type: String },
  ipAddress: { type: String, trim: true },
  userAgent: { type: String, trim: true },
  at: { type: Date, required: true, default: Date.now }
});

const immutable = function (next) {
  next(new Error('SMS consent events are append-only'));
};

smsConsentEventSchema.pre('save', function (next) {
  if (!this.isNew) return immutable(next);
  return next();
});
[
  'updateOne',
  'updateMany',
  'findOneAndUpdate',
  'findOneAndReplace',
  'replaceOne',
  'deleteOne',
  'deleteMany',
  'findOneAndDelete'
].forEach((op) => smsConsentEventSchema.pre(op, immutable));

module.exports = mongoose.model('SmsConsentEvent', smsConsentEventSchema);
