const catchAsync = require('../utils/catchAsync');
const AppError = require('../utils/appError');
const User = require('../models/users/User');
const { CHANNELS, categoriesForRole } = require('../utils/notificationPreferences');
const { SMS_CATEGORIES } = require('../utils/smsPolicy');

const buildResponse = (user) => {
  const prefs = user.notificationPreferences || {};
  return {
    muteAll: !!prefs.muteAll,
    categories: categoriesForRole(user.role).map(({ key, label, description, locked }) => ({
      key,
      label,
      description,
      locked: !!locked,
      inApp: locked ? true : prefs.categories?.[key]?.inApp !== false,
      email: locked ? true : prefs.categories?.[key]?.email !== false,
      sms: prefs.categories?.[key]?.sms === true,
      // Only booking-related categories can be sent by SMS (the registered use case)
      smsEligible: SMS_CATEGORIES.includes(key)
    }))
  };
};

const getNotificationPreferences = catchAsync(async (req, res, next) => {
  const user = await User.findById(req.user.id).select('role notificationPreferences');
  if (!user) return next(new AppError('User not found', 404));
  res.status(200).json({ status: 'success', data: buildResponse(user) });
});

const updateNotificationPreferences = catchAsync(async (req, res, next) => {
  const { muteAll, categories } = req.body || {};
  const user = await User.findById(req.user.id).select('role notificationPreferences');
  if (!user) return next(new AppError('User not found', 404));

  const allowed = new Map(categoriesForRole(user.role).map((c) => [c.key, c]));
  const $set = {};

  if (muteAll !== undefined) {
    if (typeof muteAll !== 'boolean') return next(new AppError('muteAll must be true or false', 400));
    $set['notificationPreferences.muteAll'] = muteAll;
  }

  for (const [key, channels] of Object.entries(categories || {})) {
    const category = allowed.get(key);
    if (!category) return next(new AppError(`Unknown notification category: ${key}`, 400));
    for (const channel of CHANNELS) {
      if (category.locked && channel !== 'sms') continue;
      if (channels?.[channel] === undefined) continue;
      if (typeof channels[channel] !== 'boolean') {
        return next(new AppError(`${key}.${channel} must be true or false`, 400));
      }
      $set[`notificationPreferences.categories.${key}.${channel}`] = channels[channel];
    }
  }

  const updated = Object.keys($set).length
    ? await User.findByIdAndUpdate(user._id, { $set }, { new: true }).select('role notificationPreferences')
    : user;

  res.status(200).json({ status: 'success', data: buildResponse(updated) });
});

module.exports = { getNotificationPreferences, updateNotificationPreferences };
