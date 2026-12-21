const { default: mongoose } = require("mongoose");

const notificationSchema = new mongoose.Schema({
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  title: {
    type: String,
    required: true
  },
  message: {
    type: String,
    required: true
  },
  type: {
    type: String,
    enum: ['serviceListing', 'booking',"user", 'review',"message","payout",'alert','calendar'],
    required: true
  },
  isRead: {
    type: Boolean,
    default: false
  },
  isDelivered: {
    type: Boolean,
    default: false
  },
  createdAt: {
    type: Date,
    default: Date.now
  },
  linkUrl: {
    type: String,
    default: ''
  },
  // Set when the notification is about a booking, so clients can open that booking directly
  bookingId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Booking',
    default: null,
    index: true
  }
});

module.exports = mongoose.model('Notification', notificationSchema);
