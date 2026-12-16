const crypto = require('crypto');
const SmsMessageLog = require('../models/SmsMessageLog');
const consentService = require('./smsConsent');
const { isAllowed } = require('./notificationPreferences');
const provider = require('./smsProvider');
const {
  PROGRAM,
  OPT_IN_CONFIRMATION,
  SMS_CATEGORIES,
  isProductionEnabled
} = require('./smsPolicy');

const DEFAULT_DEDUPE_WINDOW_MS = Number(process.env.SMS_DEDUPE_WINDOW_MS) || 10 * 60 * 1000;

const deps = {
  isProductionEnabled,
  toE164: consentService.toE164,
  reconcilePhoneChange: consentService.reconcilePhoneChange,
  findConsent: consentService.findConsent,
  getOptOutStatus: provider.getOptOutStatus,
  applyProviderOptOut: consentService.applyProviderOptOut,
  setProviderOptedOut: consentService.setProviderOptedOut,
  sendSms: provider.sendSms,
  createLog: (doc) => SmsMessageLog.create(doc),
  updateLog: (id, update) => SmsMessageLog.updateOne({ _id: id }, update)
};

const deny = (reason) => ({ allowed: false, reason });

// Every backend check that must pass before an SMS leaves the system. It runs at send time, so a
// message that was queued earlier is evaluated again against the latest consent and provider state.
const evaluate = async ({ user, category, kind = 'notification' }, d = deps) => {
  if (!d.isProductionEnabled()) return deny('sms_not_enabled');
  if (!user) return deny('no_user');

  const phoneE164 = d.toE164(user.contact);
  if (!phoneE164) return deny('invalid_phone');

  if (kind === 'notification') {
    if (!SMS_CATEGORIES.includes(category)) return deny('outside_registered_use_case');
    if (user.notificationPreferences?.muteAll) return deny('muted');
    if (!isAllowed(user, category, 'sms')) return deny('category_sms_off');
  }

  await d.reconcilePhoneChange(user._id, phoneE164);
  const consent = await d.findConsent(user._id, phoneE164);
  if (!consent || consent.status !== 'opted_in') return deny('no_consent');

  let status;
  try {
    status = await d.getOptOutStatus(phoneE164);
  } catch (err) {
    console.error('SMS provider opt-out check failed:', err?.message);
    return deny('provider_check_failed');
  }

  if (status.optedOut) {
    // A STOP recorded after this consent was given means the user withdrew it; sync that locally.
    // An older block only pauses delivery until the user texts START or UNSTOP.
    if (!status.at || new Date(status.at) > new Date(consent.consentedAt)) {
      await d.applyProviderOptOut(phoneE164);
    } else {
      await d.setProviderOptedOut(consent._id, true);
    }
    return deny('provider_opted_out');
  }
  if (consent.providerOptedOut) await d.setProviderOptedOut(consent._id, false);

  return { allowed: true, phoneE164, consent };
};

const slotFor = ({ user, phoneE164, category, text, dedupeKey, windowMs }) => {
  const identity = dedupeKey || crypto.createHash('sha1').update(`${category}|${text}`).digest('hex');
  const bucket = windowMs > 0 ? Math.floor(Date.now() / windowMs) : 'once';
  return `${user._id}:${phoneE164}:${identity}:${bucket}`;
};

// Sends one SMS only if the recipient is validly opted in. Returns { sent, reason }.
// Callers never need to branch on the result: in-app and email delivery are independent of SMS.
const sendTransactionalSms = async (
  { user, category, text, kind = 'notification', dedupeKey, dedupeWindowMs },
  d = deps
) => {
  try {
    const decision = await evaluate({ user, category, kind }, d);
    if (!decision.allowed) return { sent: false, reason: decision.reason };

    const body = kind === 'confirmation' || /^Gala Tab:/i.test(text) ? text : `Gala Tab: ${text}`;
    const windowMs = dedupeWindowMs ?? (kind === 'confirmation' ? 0 : DEFAULT_DEDUPE_WINDOW_MS);
    const dedupeSlot = slotFor({
      user,
      phoneE164: decision.phoneE164,
      category: kind === 'confirmation' ? 'confirmation' : category,
      text: body,
      dedupeKey,
      windowMs
    });

    let log;
    try {
      log = await d.createLog({
        user: user._id,
        phoneE164: decision.phoneE164,
        program: PROGRAM,
        kind,
        category,
        status: 'pending',
        dedupeSlot
      });
    } catch (err) {
      if (err?.code === 11000) return { sent: false, reason: 'duplicate' };
      throw err;
    }

    try {
      const { messageId } = await d.sendSms(decision.phoneE164, body);
      await d.updateLog(log._id, { $set: { status: 'sent', providerMessageId: messageId } });
      return { sent: true };
    } catch (err) {
      // Free the slot so a later retry is not mistaken for a duplicate.
      await d.updateLog(log._id, {
        $set: { status: 'failed', failureReason: String(err?.message || err).slice(0, 200) },
        $unset: { dedupeSlot: '' }
      });
      if (err?.optedOut) {
        await d.applyProviderOptOut(decision.phoneE164);
        return { sent: false, reason: 'provider_opted_out' };
      }
      console.error('SMS send failed:', err?.message);
      return { sent: false, reason: 'provider_error' };
    }
  } catch (err) {
    console.error('SMS gate error:', err?.message);
    return { sent: false, reason: 'error' };
  }
};

// Sends the opt-in confirmation once per consent event. The claim is atomic, so concurrent or
// repeated calls cannot send it twice. Nothing is sent (and nothing is claimed) until production
// messaging is enabled, so the confirmation is not lost while the number is awaiting approval.
const sendOptInConfirmation = async ({ user, consent }) => {
  if (!isProductionEnabled()) return { sent: false, reason: 'sms_not_enabled' };
  const claimed = await consentService.claimConfirmation(consent._id);
  if (!claimed) return { sent: false, reason: 'already_sent' };

  const result = await sendTransactionalSms({
    user,
    kind: 'confirmation',
    text: OPT_IN_CONFIRMATION,
    dedupeKey: `confirmation:${consent._id}:${new Date(claimed.consentedAt).getTime()}`
  });
  if (!result.sent) {
    await consentService.releaseConfirmation(consent._id);
    return result;
  }
  await consentService.logEvent({
    user: user._id,
    phoneE164: claimed.phoneE164,
    type: 'confirmation_sent',
    source: 'system'
  });
  return result;
};

module.exports = { evaluate, sendTransactionalSms, sendOptInConfirmation };
