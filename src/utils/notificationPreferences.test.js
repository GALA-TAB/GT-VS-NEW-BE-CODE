const test = require('node:test');
const assert = require('node:assert/strict');
const { getCategory, isAllowed, categoriesForRole } = require('./notificationPreferences');

test('unknown notification types fall back to the other category', () => {
  assert.equal(getCategory('booking'), 'bookings');
  assert.equal(getCategory('brand-new-type'), 'other');
  assert.equal(getCategory('calendar', 'reminders'), 'reminders');
});

test('notifications are delivered unless explicitly switched off', () => {
  assert.equal(isAllowed({}, 'bookings', 'email'), true);
  const user = { notificationPreferences: { muteAll: false, categories: { bookings: { email: false } } } };
  assert.equal(isAllowed(user, 'bookings', 'email'), false);
  assert.equal(isAllowed(user, 'bookings', 'inApp'), true);
});

test('mute all stops everything except locked categories', () => {
  const user = { notificationPreferences: { muteAll: true, categories: {} } };
  assert.equal(isAllowed(user, 'messages', 'inApp'), false);
  assert.equal(isAllowed(user, 'account', 'email'), true);
});

test('categories are limited to the user role', () => {
  const customer = categoriesForRole('customer').map((c) => c.key);
  assert.ok(customer.includes('reminders'));
  assert.ok(!customer.includes('listings'));
});
