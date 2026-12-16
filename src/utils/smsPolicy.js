// Single source of truth for the SMS program registered with AWS End User Messaging SMS
// (US toll-free, use case BOOKING, opt-in type DIGITAL_FORM). The consent wording must stay in
// sync with the frontend (src/data/smsConsent.js). Bump CONSENT_LANGUAGE_VERSION whenever
// CONSENT_TEXT changes so every stored consent records which wording the user saw.

const PROGRAM = 'BOOKING';

const CONSENT_LANGUAGE_VERSION = '2026-12-16.1';

const CONSENT_TEXT =
  'By checking this box, I agree to receive transactional text messages from Gala Tab regarding booking confirmations, reservation updates, payments and event reminders. Message frequency varies. Message and data rates may apply. Reply STOP to unsubscribe or HELP for assistance. Consent is not a condition of purchase.';

const OPT_IN_CONFIRMATION =
  'Gala Tab: You are subscribed to booking and reservation notifications. Message frequency varies. Message and data rates may apply. Reply STOP to unsubscribe or HELP for assistance.';

// The Contact page is the only verified support channel. Override with SMS_SUPPORT_URL if it moves.
const SUPPORT_URL = process.env.SMS_SUPPORT_URL || 'https://www.galatab.com/contact';

const HELP_MESSAGE = `Gala Tab: For help with booking notifications, contact support at ${SUPPORT_URL}. Message frequency varies. Message and data rates may apply. Reply STOP to unsubscribe.`;

// Only these notification categories match the registered BOOKING use case.
// Chat, review, listing and account notifications are never sent by SMS.
const SMS_CATEGORIES = ['bookings', 'reminders', 'payments'];

const KEYWORDS = {
  stop: ['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT'],
  start: ['START', 'UNSTOP', 'YES'],
  help: ['HELP', 'INFO']
};

const isProductionEnabled = () => process.env.SMS_PRODUCTION_ENABLED === 'true';

module.exports = {
  PROGRAM,
  CONSENT_LANGUAGE_VERSION,
  CONSENT_TEXT,
  OPT_IN_CONFIRMATION,
  SUPPORT_URL,
  HELP_MESSAGE,
  SMS_CATEGORIES,
  KEYWORDS,
  isProductionEnabled
};
