const mongoose = require('mongoose');

// Current SMS consent state for one user + one phone number + one messaging program.
// Consent belongs to the phone number it was given for: changing the number never carries
// consent over. The full history lives in SmsConsentEvent.
const smsConsentSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    phoneE164: { type: String, required: true, index: true },
    program: { type: String, required: true, default: 'BOOKING' },
    status: { type: String, enum: ['opted_in', 'opted_out'], required: true },
    consentedAt: { type: Date, required: true },
    // Where the consent was collected, e.g. signup_form | account_settings
    consentSource: { type: String, required: true },
    languageVersion: { type: String, required: true },
    optedOutAt: { type: Date, default: null },
    // signup_form | account_settings | provider_stop | phone_changed | admin
    optOutSource: { type: String, default: null },
    // True while the messaging provider (carrier-managed STOP) blocks this number
    providerOptedOut: { type: Boolean, default: false },
    // Set once per consent event so the opt-in confirmation is never sent twice
    confirmationSentAt: { type: Date, default: null },
    ipAddress: { type: String, trim: true },
    userAgent: { type: String, trim: true }
  },
  { timestamps: true }
);

smsConsentSchema.index({ user: 1, phoneE164: 1, program: 1 }, { unique: true });

module.exports = mongoose.model('SmsConsent', smsConsentSchema);
