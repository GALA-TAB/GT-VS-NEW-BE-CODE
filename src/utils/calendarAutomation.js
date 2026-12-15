const cron = require('node-cron');
const { google } = require('googleapis');
const Booking = require('../models/Bookings');
const ServiceListing = require('../models/ServiceListing');
const User = require('../models/users/User');
const CalendarReminderLog = require('../models/CalendarReminderLog');
const sendNotification = require('./storeNotification');
const { createUserOAuthClient } = require('../controllers/googleOAuthController');

const HOUR = 60 * 60 * 1000;
const VENDOR_CALENDAR_LINK = '/vendor-dashboard/calendar';
const VENDOR_BOOKINGS_LINK = '/vendor-dashboard/comfirm-Bookings';
const CUSTOMER_BOOKINGS_LINK = '/user-dashboard/user-booking?tab=0';
const MAX_NEW_EVENT_NOTIFICATIONS = 5;

const formatWhen = (date, timeZone = 'UTC') => {
  try {
    return new Date(date).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone });
  } catch (err) {
    return new Date(date).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' });
  }
};

const getCalendar = async (userId) =>
  google.calendar({ version: 'v3', auth: await createUserOAuthClient(userId) });

// Returns true only the first time a reminder is recorded for this user/event/kind
const claimReminder = async (userId, eventKey, kind) => {
  try {
    await CalendarReminderLog.create({ userId, eventKey, kind });
    return true;
  } catch (err) {
    if (err.code === 11000) return false;
    throw err;
  }
};

const getConnectedVendors = () =>
  User.find({ 'googleCalendar.isConnected': true }).select('_id googleCalendar.lastPolledAt').lean();

// Deterministic id (base32hex) so a retried insert can never create a duplicate event
const bookingEventId = (bookingId) => `gala${bookingId}`;

// Pushes confirmed bookings into each connected vendor's Google Calendar and removes cancelled ones
const syncBookingsToCalendar = async (vendorIds) => {
  const listings = await ServiceListing.find({ vendorId: { $in: vendorIds } })
    .select('_id vendorId title')
    .lean();
  if (!listings.length) return;
  const listingById = new Map(listings.map((l) => [String(l._id), l]));
  const listingIds = listings.map((l) => l._id);
  const calendars = new Map();

  const calendarFor = async (vendorId) => {
    const key = String(vendorId);
    if (!calendars.has(key)) calendars.set(key, await getCalendar(vendorId));
    return calendars.get(key);
  };

  const toCreate = await Booking.find({
    service: { $in: listingIds },
    status: 'booked',
    googleCalendarEventId: null,
    checkOut: { $gte: new Date() },
    isDeleted: { $ne: true }
  }).populate('user', 'firstName lastName');

  for (const booking of toCreate) {
    const listing = listingById.get(String(booking.service));
    try {
      const calendar = await calendarFor(listing.vendorId);
      const eventId = bookingEventId(booking._id);
      const customerName = [booking.user?.firstName, booking.user?.lastName].filter(Boolean).join(' ');
      try {
        await calendar.events.insert({
          calendarId: 'primary',
          resource: {
            id: eventId,
            summary: `Gala Tab booking: ${listing.title || 'Service'}`,
            description: [
              customerName && `Customer: ${customerName}`,
              booking.guests && `Guests: ${booking.guests}`,
              booking.bookingRef && `Booking ref: ${booking.bookingRef}`
            ]
              .filter(Boolean)
              .join('\n'),
            start: { dateTime: booking.checkIn.toISOString(), timeZone: 'UTC' },
            end: { dateTime: booking.checkOut.toISOString(), timeZone: 'UTC' },
            extendedProperties: { private: { galaTab: 'booking', galaBookingId: String(booking._id) } }
          }
        });
      } catch (err) {
        // 409 means the event already exists from an earlier attempt
        if (err.code !== 409) throw err;
      }
      await Booking.updateOne({ _id: booking._id }, { googleCalendarEventId: eventId });
    } catch (err) {
      console.error('[calendarAutomation] Failed to add booking to Google Calendar:', booking._id, err.message);
    }
  }

  const toRemove = await Booking.find({
    service: { $in: listingIds },
    status: { $in: ['canceled', 'rejected'] },
    googleCalendarEventId: { $ne: null }
  });

  for (const booking of toRemove) {
    const listing = listingById.get(String(booking.service));
    try {
      const calendar = await calendarFor(listing.vendorId);
      try {
        await calendar.events.delete({ calendarId: 'primary', eventId: booking.googleCalendarEventId });
      } catch (err) {
        // Already gone from Google Calendar
        if (err.code !== 404 && err.code !== 410) throw err;
      }
      await Booking.updateOne({ _id: booking._id }, { googleCalendarEventId: null });
    } catch (err) {
      console.error('[calendarAutomation] Failed to remove booking from Google Calendar:', booking._id, err.message);
    }
  }
};

const sendBookingReminders = async () => {
  const now = Date.now();
  const bookings = await Booking.find({
    status: 'booked',
    checkIn: { $gt: new Date(now), $lte: new Date(now + 24 * HOUR) },
    isDeleted: { $ne: true }
  }).populate('service', 'title vendorId');

  for (const booking of bookings) {
    const kind = booking.checkIn.getTime() - now <= HOUR ? '1h' : '24h';
    const title = booking.service?.title || 'your booking';
    const when = formatWhen(booking.checkIn);
    const lead = kind === '1h' ? 'starts in about an hour' : 'is coming up in the next 24 hours';
    const recipients = [
      { userId: booking.user, linkUrl: CUSTOMER_BOOKINGS_LINK },
      { userId: booking.service?.vendorId, linkUrl: VENDOR_BOOKINGS_LINK }
    ];

    for (const { userId, linkUrl } of recipients) {
      if (!userId) continue;
      try {
        if (!(await claimReminder(userId, `booking:${booking._id}`, kind))) continue;
        await sendNotification({
          userId,
          title: kind === '1h' ? 'Booking starts in 1 hour' : 'Booking reminder',
          message: `Your booking for ${title} ${lead} (${when}).`,
          type: 'calendar',
          category: 'reminders',
          linkUrl
        });
      } catch (err) {
        console.error('[calendarAutomation] Booking reminder failed:', booking._id, err.message);
      }
    }
  }
};

// Notifies a vendor about events added directly in Google Calendar and reminds them of upcoming ones
const pollVendorCalendar = async (vendor) => {
  const vendorId = vendor._id;
  const calendar = await getCalendar(vendorId);
  const pollStartedAt = new Date();
  const lastPolledAt = vendor.googleCalendar?.lastPolledAt;

  // First poll only sets the baseline so existing events don't flood the vendor
  if (lastPolledAt) {
    const { data } = await calendar.events.list({
      calendarId: 'primary',
      updatedMin: new Date(lastPolledAt).toISOString(),
      singleEvents: false,
      showDeleted: false,
      maxResults: 50
    });

    const added = (data.items || []).filter(
      (event) =>
        event.status !== 'cancelled' &&
        event.start &&
        !event.extendedProperties?.private?.galaTab &&
        event.created &&
        new Date(event.created) >= new Date(lastPolledAt)
    );

    if (added.length > MAX_NEW_EVENT_NOTIFICATIONS) {
      await sendNotification({
        userId: vendorId,
        title: 'New Google Calendar events',
        message: `${added.length} new events were added to your Google Calendar.`,
        type: 'calendar',
        linkUrl: VENDOR_CALENDAR_LINK,
        email: false
      });
    } else {
      for (const event of added) {
        const startsAt = event.start.dateTime || event.start.date;
        const zone = event.start.dateTime ? event.start.timeZone || 'UTC' : 'UTC';
        const when = event.start.dateTime ? formatWhen(startsAt, zone) : new Date(startsAt).toDateString();
        await sendNotification({
          userId: vendorId,
          title: 'New Google Calendar event',
          message: `"${event.summary || 'Untitled event'}" was added to your Google Calendar for ${when}.`,
          type: 'calendar',
          linkUrl: VENDOR_CALENDAR_LINK,
          email: false
        });
      }
    }
  }

  await User.updateOne({ _id: vendorId }, { 'googleCalendar.lastPolledAt': pollStartedAt });

  const now = Date.now();
  const { data: upcoming } = await calendar.events.list({
    calendarId: 'primary',
    timeMin: new Date(now).toISOString(),
    timeMax: new Date(now + 24 * HOUR).toISOString(),
    singleEvents: true,
    orderBy: 'startTime',
    maxResults: 50
  });

  for (const event of upcoming.items || []) {
    const startsAt = event.start?.dateTime;
    const declined = (event.attendees || []).some((a) => a.self && a.responseStatus === 'declined');
    // Booking events are reminded through the booking itself; all-day events have no start time
    if (!startsAt || event.status === 'cancelled' || declined || event.extendedProperties?.private?.galaTab === 'booking') {
      continue;
    }
    const startMs = new Date(startsAt).getTime();
    if (startMs <= now) continue;

    const kind = startMs - now <= HOUR ? '1h' : '24h';
    if (!(await claimReminder(vendorId, `google:${event.id}`, kind))) continue;
    await sendNotification({
      userId: vendorId,
      title: kind === '1h' ? 'Event starts in 1 hour' : 'Upcoming calendar event',
      message: `"${event.summary || 'Untitled event'}" ${
        kind === '1h' ? 'starts in about an hour' : 'is coming up in the next 24 hours'
      } (${formatWhen(startsAt, event.start.timeZone || 'UTC')}).`,
      type: 'calendar',
      category: 'reminders',
      linkUrl: VENDOR_CALENDAR_LINK,
      email: false
    });
  }
};

const runCalendarAutomation = async () => {
  try {
    await sendBookingReminders();
  } catch (err) {
    console.error('[calendarAutomation] Booking reminders failed:', err.message);
  }

  let vendors = [];
  try {
    vendors = await getConnectedVendors();
    if (vendors.length) await syncBookingsToCalendar(vendors.map((v) => v._id));
  } catch (err) {
    console.error('[calendarAutomation] Booking sync failed:', err.message);
  }

  for (const vendor of vendors) {
    try {
      await pollVendorCalendar(vendor);
    } catch (err) {
      console.error('[calendarAutomation] Calendar poll failed for vendor', String(vendor._id), err.message);
    }
  }
};

let running = false;
cron.schedule('*/10 * * * *', async () => {
  if (running) return;
  running = true;
  try {
    await runCalendarAutomation();
  } finally {
    running = false;
  }
});

module.exports = { runCalendarAutomation, syncBookingsToCalendar, bookingEventId };
