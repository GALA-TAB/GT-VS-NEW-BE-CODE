const Notification = require('../models/Notification');
const NotificationPermission = require('../models/NotificationPermission');
const User = require('../models/users/User');
const Email = require('./email');
const { sendTwilioSms } = require('./sendTwilioSms');
const { getIO } = require('./socket');
const { getCategory, isAllowed } = require('./notificationPreferences');

const sendEmail = async (user, title, message) => {
  const emailInstance = new Email(user.email, user.firstName);
  await emailInstance.sendTextEmail(title, message, { attachment: null });
};

const sendNotification = async ({ userId, title, message, type, fortype, permission: tab, linkUrl, email = true, category }) => {
  console.log('Sending notification:', { userId, title, message, type, fortype, tab, linkUrl });
  try {
    const io = getIO();
    const user = await User.findById(userId);
    if (!user) {
      return;
    }
    // Every notification maps to a category the recipient can switch off (see notificationPreferences.js)
    const notifCategory = getCategory(type, category);
    console.log('Sending notification to user:', user, fortype);

    // Admin Notification Handling
    if (user.role === 'admin' && fortype) {
      const permissions = await NotificationPermission.findOne({ type: fortype });
      console.log('Admin notification permissions:', permissions);

      if (!permissions) {
        console.log('Notification permission not found for type:', fortype);
        return;
      }

      // Email
      if (permissions.email === true) {
        if (permissions.admin && isAllowed(user, notifCategory, 'email')) {
          await sendEmail(user, title, message);
        }
        if (permissions.subadmin) {
          const subAdmins = await User.find({ adminRole: 'subAdmin' }).populate('templateId');
          for (const subAdmin of subAdmins) {
            if (
              subAdmin.email &&
              subAdmin?.templateId?.tabPermissions?.includes(tab) &&
              isAllowed(subAdmin, notifCategory, 'email')
            ) {
              await sendEmail(subAdmin, title, message);
            }
          }
        }
      }

      // SMS
      if (permissions.sms === true) {
        if (permissions.subadmin === true) {
          const subAdmins = await User.find({ adminRole: 'subAdmin' }).populate('templateId');
          for (const subAdmin of subAdmins) {
            if (subAdmin.contact && subAdmin?.templateId?.tabPermissions?.includes(tab)) {
              const smsResponse = await sendTwilioSms(subAdmin.contact, message);
            }
          }
          if (permissions.admin === true) {
            const smsResponse = await sendTwilioSms(user.contact, message);
          }
        }
      }

      console.log('Permissions:..........', permissions);
      // Mobile Notification
      if (permissions.mobile === true) {
        if (permissions.admin === true && isAllowed(user, notifCategory, 'inApp')) {
          const notification = new Notification({ userId: user._id, title, message, type , linkUrl });
          await notification.save();
          io.to('notification_admin').emit('notification', notification);
        }

        if (permissions.subadmin === true) {
          const subAdmins = await User.find({ adminRole: 'subAdmin' }).populate('templateId');
          console.log('Subadmin notification permissions:', tab);
          for (const subAdmin of subAdmins) {
            console.log('Checking subAdmin:', subAdmin._id, subAdmin?.templateId?.tabPermissions);
            if (subAdmin?.templateId?.tabPermissions?.includes(tab) && isAllowed(subAdmin, notifCategory, 'inApp')) {
              const subNotification = new Notification({
                userId: subAdmin._id,
                title,
                message,
                type,
                linkUrl
                
              });
              await subNotification.save();
              io.to(`notification_subAdmin_${subAdmin?._id}`).emit('notification', subNotification);
            }
          }
        }
      }

      return 0;
    }

    // Save in-app notification FIRST so it persists even if email/socket fail
    if (isAllowed(user, notifCategory, 'inApp')) {
      const newNotification = new Notification({
        userId: user._id,
        title,
        message,
        type,
        linkUrl
      });

      await newNotification.save();

      // Emit via socket (real-time push)
      const room = io.sockets.adapter.rooms.get(user._id.toString());
      if (room) {
        newNotification.isDelivered = true;
        await newNotification.save();
        io.to(user._id.toString()).emit('notification', newNotification);
      }
    }

    // Send email last — failure must not block notification delivery
    if (email && isAllowed(user, notifCategory, 'email')) {
      try {
        await sendEmail(user, title, message);
      } catch (emailErr) {
        console.error('Email send failed (notification still saved):', emailErr.message);
      }
    }

    // SMS is opt-in per category (see notificationPreferences.js)
    if (user.contact && isAllowed(user, notifCategory, 'sms')) {
      try {
        await sendTwilioSms(user.contact, message);
      } catch (smsErr) {
        console.error('SMS send failed (notification still saved):', smsErr.message);
      }
    }

    // if (user.contact) {
    //   const smsResponse = await sendTwilioSms(user.contact, message);
    //   console.log('SMS sent:', smsResponse);
    // }
  } catch (error) {
    console.error('Notification middleware error:', error);
  }
};

module.exports = sendNotification;
