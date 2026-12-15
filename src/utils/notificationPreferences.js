// Per-user notification toggles.
// Every notification sent through sendNotification (storeNotification.js / socket.js) is mapped to a
// category here, so any new notification is controllable automatically: unknown types fall back to 'other'.
// To add a category, add it to CATEGORIES and (optionally) map a notification type to it in TYPE_TO_CATEGORY.

const ALL = ['customer', 'vendor', 'admin'];

const CATEGORIES = {
  bookings: { label: 'Bookings', description: 'New, confirmed, changed and canceled bookings', roles: ALL },
  messages: { label: 'Chat messages', description: 'New messages in your inbox', roles: ALL },
  reminders: { label: 'Reminders', description: '24-hour and 1-hour reminders before bookings and events', roles: ['customer', 'vendor'] },
  calendar: { label: 'Calendar', description: 'Calendar events and scheduled meetings', roles: ['customer', 'vendor'] },
  payments: { label: 'Payments & payouts', description: 'Payments, refunds, cards and payouts', roles: ALL },
  disputes: { label: 'Disputes', description: 'Dispute updates and resolutions', roles: ALL },
  reviews: { label: 'Reviews', description: 'New reviews and review reports', roles: ALL },
  listings: { label: 'Listings', description: 'Service listing updates and approvals', roles: ['vendor', 'admin'] },
  account: {
    label: 'Account & verification',
    description: 'Verification, security and important alerts (always on)',
    roles: ALL,
    locked: true
  },
  other: { label: 'Other', description: 'Everything else', roles: ALL }
};

const TYPE_TO_CATEGORY = {
  booking: 'bookings',
  message: 'messages',
  calendar: 'calendar',
  review: 'reviews',
  payout: 'payments',
  payment: 'payments',
  card: 'payments',
  dispute: 'disputes',
  serviceListing: 'listings',
  alert: 'account',
  user: 'account'
};

const CHANNELS = ['inApp', 'email', 'sms'];

const getCategory = (type, explicitCategory) => {
  if (explicitCategory && CATEGORIES[explicitCategory]) return explicitCategory;
  return TYPE_TO_CATEGORY[type] || 'other';
};

// channel: 'inApp' | 'email' | 'sms'. In-app and email are delivered unless explicitly switched off.
// SMS costs money and was never sent to users before, so it is opt-in: only sent when switched on.
const isAllowed = (user, category, channel) => {
  const prefs = user?.notificationPreferences;
  if (channel === 'sms') {
    if (prefs?.muteAll) return false;
    return prefs?.categories?.[category]?.sms === true;
  }
  if (CATEGORIES[category]?.locked) return true;
  if (!prefs) return true;
  if (prefs.muteAll) return false;
  return prefs.categories?.[category]?.[channel] !== false;
};

const categoriesForRole = (role) =>
  Object.entries(CATEGORIES)
    .filter(([, c]) => c.roles.includes(role))
    .map(([key, c]) => ({ key, ...c }));

module.exports = { CATEGORIES, CHANNELS, getCategory, isAllowed, categoriesForRole };
