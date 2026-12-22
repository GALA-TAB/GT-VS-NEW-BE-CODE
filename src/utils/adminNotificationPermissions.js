const NotificationPermission = require('../models/NotificationPermission');

// Used when no row exists for a notification type (only a handful of types are listed in the admin
// settings), so admins and sub-admins still get the in-app notification instead of it being dropped.
// Email and SMS stay off unless an admin switches them on for that type.
const DEFAULT_ADMIN_PERMISSIONS = Object.freeze({
  admin: true,
  subadmin: true,
  mobile: true,
  email: false,
  sms: false
});

const getAdminPermissions = async (type) =>
  (await NotificationPermission.findOne({ type })) || DEFAULT_ADMIN_PERMISSIONS;

module.exports = { DEFAULT_ADMIN_PERMISSIONS, getAdminPermissions };
