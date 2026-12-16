const https = require('https');
const MessageValidator = require('sns-validator');
const catchAsync = require('../utils/catchAsync');
const AppError = require('../utils/appError');
const User = require('../models/users/User');
const consentService = require('../utils/smsConsent');
const provider = require('../utils/smsProvider');
const { sendOptInConfirmation } = require('../utils/sendTransactionalSms');
const {
  PROGRAM,
  CONSENT_LANGUAGE_VERSION,
  SUPPORT_URL,
  KEYWORDS,
  isProductionEnabled
} = require('../utils/smsPolicy');

const clientIp = (req) => req.ip || req.headers['x-forwarded-for'];

const buildStatus = async (user) => {
  const phoneE164 = consentService.toE164(user.contact);
  if (phoneE164) await consentService.reconcilePhoneChange(user._id, phoneE164);
  const consent = await consentService.findConsent(user._id, phoneE164);

  let providerOptedOut = !!consent?.providerOptedOut;
  if (consent && isProductionEnabled()) {
    // Best effort: show the user the provider's current view of their number.
    try {
      const status = await provider.getOptOutStatus(phoneE164);
      providerOptedOut = status.optedOut;
      if (status.optedOut !== !!consent.providerOptedOut) {
        await consentService.setProviderOptedOut(consent._id, status.optedOut);
      }
    } catch (err) {
      console.error('SMS status provider check failed:', err?.message);
    }
  }

  return {
    program: PROGRAM,
    hasValidPhone: !!phoneE164,
    phoneMasked: consentService.maskPhone(phoneE164),
    optedIn: consent?.status === 'opted_in',
    consentedAt: consent?.consentedAt || null,
    optedOutAt: consent?.status === 'opted_out' ? consent.optedOutAt : null,
    languageVersion: consent?.languageVersion || null,
    providerOptedOut,
    programNumber: process.env.SMS_TOLL_FREE_NUMBER || null,
    currentLanguageVersion: CONSENT_LANGUAGE_VERSION,
    supportUrl: SUPPORT_URL
  };
};

const getSmsConsent = catchAsync(async (req, res, next) => {
  const user = await User.findById(req.user.id).select('contact');
  if (!user) return next(new AppError('User not found', 404));
  res.status(200).json({ status: 'success', data: await buildStatus(user) });
});

const optIn = catchAsync(async (req, res, next) => {
  const { consent, languageVersion } = req.body || {};
  if (consent !== true) return next(new AppError('Explicit consent is required', 400));
  if (languageVersion !== CONSENT_LANGUAGE_VERSION) {
    return next(new AppError('The consent wording has been updated. Please refresh the page and try again.', 409));
  }

  const user = await User.findById(req.user.id).select('contact firstName notificationPreferences');
  if (!user) return next(new AppError('User not found', 404));
  const phoneE164 = consentService.toE164(user.contact);
  if (!phoneE164) {
    return next(new AppError('Add a valid mobile phone number to your profile before turning on text messages.', 400));
  }

  const { consent: record, isNewConsentEvent } = await consentService.recordOptIn({
    userId: user._id,
    phoneE164,
    source: 'account_settings',
    languageVersion,
    ipAddress: clientIp(req),
    userAgent: req.headers['user-agent']
  });

  if (isNewConsentEvent) {
    await consentService.enableSmsCategories(user._id);
    try {
      await sendOptInConfirmation({ user, consent: record });
    } catch (err) {
      console.error('SMS opt-in confirmation failed:', err?.message);
    }
  }

  res.status(200).json({ status: 'success', data: await buildStatus(user) });
});

const optOut = catchAsync(async (req, res, next) => {
  const user = await User.findById(req.user.id).select('contact');
  if (!user) return next(new AppError('User not found', 404));
  const phoneE164 = consentService.toE164(user.contact);
  if (phoneE164) {
    await consentService.recordOptOut({
      userId: user._id,
      phoneE164,
      source: 'account_settings',
      ipAddress: clientIp(req),
      userAgent: req.headers['user-agent']
    });
  }
  res.status(200).json({ status: 'success', data: await buildStatus(user) });
});

// Admin-only audit view of one user's consent records and full history.
const getUserConsentHistory = catchAsync(async (req, res, next) => {
  const user = await User.findById(req.params.userId).select('_id contact');
  if (!user) return next(new AppError('User not found', 404));
  res.status(200).json({ status: 'success', data: await consentService.history(user._id) });
});

// ---------------------------------------------------------------------------
// Inbound messages: AWS End User Messaging SMS (two-way) -> SNS topic -> this endpoint.
// STOP/START/HELP replies on toll-free numbers are sent by the carrier/AWS. We only mirror their
// effect locally and never send a reply of our own.
// ---------------------------------------------------------------------------
const validator = new MessageValidator();
const validateSns = (message) =>
  new Promise((resolve, reject) => validator.validate(message, (err) => (err ? reject(err) : resolve())));

const confirmSubscription = (url) =>
  new Promise((resolve, reject) => {
    const { hostname, protocol } = new URL(url);
    if (protocol !== 'https:' || !/^sns\.[a-z0-9-]+\.amazonaws\.com(\.cn)?$/.test(hostname)) {
      return reject(new Error('Unexpected SubscribeURL'));
    }
    https.get(url, (r) => { r.resume(); r.on('end', resolve); }).on('error', reject);
  });

const keywordOf = (payload) => {
  const raw = payload.messageKeyword || String(payload.messageBody || '').trim().split(/\s+/)[0] || '';
  return raw.toUpperCase();
};

const handleInboundSms = async (req, res) => {
  let envelope;
  try {
    envelope = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    await validateSns(envelope);
    const expectedTopic = process.env.SMS_INBOUND_TOPIC_ARN;
    if (expectedTopic && envelope.TopicArn !== expectedTopic) throw new Error('Unexpected topic');
  } catch (err) {
    console.error('Rejected inbound SMS webhook:', err?.message);
    return res.status(403).json({ status: 'fail' });
  }

  try {
    if (envelope.Type === 'SubscriptionConfirmation') {
      await confirmSubscription(envelope.SubscribeURL);
    } else if (envelope.Type === 'Notification') {
      const payload = JSON.parse(envelope.Message);
      const phoneE164 = consentService.toE164(payload.originationNumber);
      const keyword = keywordOf(payload);
      if (phoneE164) {
        if (KEYWORDS.stop.includes(keyword)) await consentService.applyProviderOptOut(phoneE164);
        else if (KEYWORDS.start.includes(keyword)) await consentService.applyProviderStart(phoneE164);
        // HELP is answered by the provider keyword response (see configure-sms-keywords.js).
      }
    }
  } catch (err) {
    console.error('Inbound SMS handling failed:', err?.message);
    return res.status(500).json({ status: 'error' });
  }
  return res.status(200).json({ status: 'success' });
};

module.exports = {
  getSmsConsent,
  optIn,
  optOut,
  getUserConsentHistory,
  handleInboundSms
};
