const { PhoneNumberUtil, PhoneNumberFormat } = require('google-libphonenumber');
const SmsConsent = require('../models/SmsConsent');
const SmsConsentEvent = require('../models/SmsConsentEvent');
const User = require('../models/users/User');
const {
  PROGRAM,
  CONSENT_LANGUAGE_VERSION,
  CONSENT_TEXT,
  SMS_CATEGORIES
} = require('./smsPolicy');

const phoneUtil = PhoneNumberUtil.getInstance();

// Normalizes any stored/typed phone number to E.164, or returns null when it is not a valid number.
const toE164 = (raw, defaultRegion = 'US') => {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const trimmed = raw.trim();
    const number = trimmed.startsWith('+')
      ? phoneUtil.parse(trimmed)
      : phoneUtil.parse(trimmed, defaultRegion);
    return phoneUtil.isValidNumber(number) ? phoneUtil.format(number, PhoneNumberFormat.E164) : null;
  } catch {
    return null;
  }
};

const maskPhone = (e164) => (e164 ? `${e164.slice(0, 2)}${'•'.repeat(Math.max(e164.length - 6, 0))}${e164.slice(-4)}` : null);

const logEvent = (fields) => SmsConsentEvent.create({ program: PROGRAM, ...fields });

// Consent given for an earlier number must not apply to the user's current number.
// Closes out any active consent whose number no longer matches the user's contact.
const reconcilePhoneChange = async (userId, currentE164) => {
  const stale = await SmsConsent.find({
    user: userId,
    program: PROGRAM,
    status: 'opted_in',
    ...(currentE164 ? { phoneE164: { $ne: currentE164 } } : {})
  });
  for (const consent of stale) {
    const now = new Date();
    const updated = await SmsConsent.findOneAndUpdate(
      { _id: consent._id, status: 'opted_in' },
      { $set: { status: 'opted_out', optedOutAt: now, optOutSource: 'phone_changed' } }
    );
    if (updated) {
      await logEvent({
        user: userId,
        phoneE164: consent.phoneE164,
        type: 'phone_changed',
        source: 'phone_changed',
        at: now
      });
    }
  }
};

const findConsent = (userId, phoneE164) =>
  phoneE164 ? SmsConsent.findOne({ user: userId, phoneE164, program: PROGRAM }) : null;

// Records an explicit opt-in for the user's current number. Returns
// { consent, isNewConsentEvent }; repeating an opt-in that is already active changes nothing.
const recordOptIn = async ({
  userId,
  phoneE164,
  source,
  languageVersion = CONSENT_LANGUAGE_VERSION,
  ipAddress,
  userAgent,
  consentedAt = new Date()
}) => {
  await reconcilePhoneChange(userId, phoneE164);

  const existing = await findConsent(userId, phoneE164);
  if (existing?.status === 'opted_in') return { consent: existing, isNewConsentEvent: false };

  const fields = {
    status: 'opted_in',
    consentedAt,
    consentSource: source,
    languageVersion,
    optedOutAt: null,
    optOutSource: null,
    confirmationSentAt: null,
    ipAddress,
    userAgent
  };
  const consent = await SmsConsent.findOneAndUpdate(
    { user: userId, phoneE164, program: PROGRAM },
    { $set: fields },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
  await logEvent({
    user: userId,
    phoneE164,
    type: 'opt_in',
    source,
    languageVersion,
    consentText: languageVersion === CONSENT_LANGUAGE_VERSION ? CONSENT_TEXT : undefined,
    ipAddress,
    userAgent,
    at: consentedAt
  });
  return { consent, isNewConsentEvent: true };
};

const recordOptOut = async ({ userId, phoneE164, source, ipAddress, userAgent }) => {
  const now = new Date();
  const consent = await SmsConsent.findOneAndUpdate(
    { user: userId, phoneE164, program: PROGRAM, status: 'opted_in' },
    { $set: { status: 'opted_out', optedOutAt: now, optOutSource: source } },
    { new: true }
  );
  if (!consent) return null;
  await logEvent({ user: userId, phoneE164, type: 'opt_out', source, ipAddress, userAgent, at: now });
  return consent;
};

// Carrier/provider STOP: applies to every account that consented with this number.
const applyProviderOptOut = async (phoneE164) => {
  const now = new Date();
  const consents = await SmsConsent.find({ phoneE164, program: PROGRAM, status: 'opted_in' });
  for (const c of consents) {
    await SmsConsent.updateOne(
      { _id: c._id, status: 'opted_in' },
      { $set: { status: 'opted_out', optedOutAt: now, optOutSource: 'provider_stop', providerOptedOut: true } }
    );
    await logEvent({ user: c.user, phoneE164, type: 'provider_opt_out', source: 'provider_stop', at: now });
  }
  // Remember the block on already opted-out records too, so a later re-opt-in is explained correctly.
  await SmsConsent.updateMany({ phoneE164, program: PROGRAM }, { $set: { providerOptedOut: true } });
  return consents.length;
};

// START/UNSTOP lifts the provider block only. It does not create consent: the user still has to
// enable SMS in their settings.
const applyProviderStart = async (phoneE164) => {
  const now = new Date();
  const blocked = await SmsConsent.find({ phoneE164, program: PROGRAM, providerOptedOut: true });
  for (const c of blocked) {
    await SmsConsent.updateOne({ _id: c._id }, { $set: { providerOptedOut: false } });
    await logEvent({ user: c.user, phoneE164, type: 'provider_opt_in', source: 'provider_start', at: now });
  }
  return blocked.length;
};

const setProviderOptedOut = (consentId, value) =>
  SmsConsent.updateOne({ _id: consentId }, { $set: { providerOptedOut: value } });

// Atomically claims the single opt-in confirmation for this consent event.
const claimConfirmation = (consentId) =>
  SmsConsent.findOneAndUpdate(
    { _id: consentId, status: 'opted_in', confirmationSentAt: null },
    { $set: { confirmationSentAt: new Date() } },
    { new: true }
  );

const releaseConfirmation = (consentId) =>
  SmsConsent.updateOne({ _id: consentId }, { $set: { confirmationSentAt: null } });

// Turning SMS on switches on the booking categories, except any the user explicitly switched off.
const enableSmsCategories = async (userId) => {
  const user = await User.findById(userId).select('notificationPreferences');
  const $set = {};
  for (const key of SMS_CATEGORIES) {
    if (user?.notificationPreferences?.categories?.[key]?.sms !== false) {
      $set[`notificationPreferences.categories.${key}.sms`] = true;
    }
  }
  if (Object.keys($set).length) await User.updateOne({ _id: userId }, { $set });
};

const history = async (userId) => ({
  consents: await SmsConsent.find({ user: userId }).sort({ updatedAt: -1 }).lean(),
  events: await SmsConsentEvent.find({ user: userId }).sort({ at: -1 }).lean()
});

module.exports = {
  toE164,
  maskPhone,
  reconcilePhoneChange,
  findConsent,
  recordOptIn,
  recordOptOut,
  applyProviderOptOut,
  applyProviderStart,
  setProviderOptedOut,
  claimConfirmation,
  releaseConfirmation,
  logEvent,
  enableSmsCategories,
  history
};
