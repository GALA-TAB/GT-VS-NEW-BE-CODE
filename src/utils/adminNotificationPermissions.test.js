const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const stub = (relative, exports) => {
  const resolved = require.resolve(path.join(__dirname, relative));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};

const load = (rows) => {
  stub('../models/NotificationPermission', { findOne: async ({ type }) => rows[type] || null });
  delete require.cache[require.resolve('./adminNotificationPermissions')];
  return require('./adminNotificationPermissions');
};

test('a type without a settings row still reaches admins and sub-admins in-app', async () => {
  const { getAdminPermissions } = load({});
  const permissions = await getAdminPermissions('booking');
  assert.equal(permissions.admin, true);
  assert.equal(permissions.subadmin, true);
  assert.equal(permissions.mobile, true);
  assert.equal(permissions.email, false);
  assert.equal(permissions.sms, false);
});

test('a saved settings row is respected, including when it switches things off', async () => {
  const row = { type: 'customer_support', admin: true, subadmin: false, mobile: false };
  const { getAdminPermissions } = load({ customer_support: row });
  assert.equal(await getAdminPermissions('customer_support'), row);
});
