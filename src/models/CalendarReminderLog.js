const mongoose = require('mongoose');

// One row per reminder actually sent; the unique index keeps reminders idempotent
const calendarReminderLogSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  eventKey: { type: String, required: true },
  kind: { type: String, enum: ['24h', '1h'], required: true },
  createdAt: { type: Date, default: Date.now, expires: 60 * 60 * 24 * 30 }
});

calendarReminderLogSchema.index({ userId: 1, eventKey: 1, kind: 1 }, { unique: true });

module.exports = mongoose.model('CalendarReminderLog', calendarReminderLogSchema);
