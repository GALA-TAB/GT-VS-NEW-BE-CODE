/**
 * One-time migration: give existing booking notifications a bookingId and point their linkUrl at the booking.
 *
 * A notification is only updated when exactly one booking can be identified from its own text/link
 * (booking reference, "booking #<id>", a booking detail link or a dispute link) and the recipient is that
 * booking's customer, its vendor or an admin. Anything else is left untouched and reported.
 *
 * Preview:  node migrate-notification-booking-links.js --dry-run
 * Run:      node migrate-notification-booking-links.js
 * Safe to re-run: only notifications without a bookingId are looked at.
 */

require('dotenv').config();
const mongoose = require('mongoose');
const { findBookingHints } = require('./src/utils/notificationBookingHints');
const { buildBookingLink } = require('./src/utils/bookingNotification');

const BATCH_SIZE = 500;
const dryRun = process.argv.includes('--dry-run');

const asId = (value) => (value ? String(value) : '');

async function migrate() {
  await mongoose.connect(process.env.MONGO_URI);
  console.log(`Connected to MongoDB${dryRun ? ' (dry run, nothing will be written)' : ''}`);

  const db = mongoose.connection;
  const notifications = db.collection('notifications');
  const bookings = db.collection('bookings');
  const listings = db.collection('servicelistings');
  const disputes = db.collection('disputes');
  const users = db.collection('users');

  const bookingCache = new Map();
  const vendorCache = new Map();
  const roleCache = new Map();

  const loadBooking = async (filter, cacheKey) => {
    if (bookingCache.has(cacheKey)) return bookingCache.get(cacheKey);
    const booking = await bookings.findOne(filter, { projection: { bookingRef: 1, status: 1, user: 1, service: 1 } });
    bookingCache.set(cacheKey, booking);
    return booking;
  };

  const vendorOf = async (booking) => {
    const key = asId(booking.service);
    if (!vendorCache.has(key)) {
      const listing = await listings.findOne({ _id: booking.service }, { projection: { vendorId: 1 } });
      vendorCache.set(key, asId(listing?.vendorId));
    }
    return vendorCache.get(key);
  };

  const roleOf = async (userId) => {
    const key = asId(userId);
    if (!roleCache.has(key)) {
      const user = await users.findOne({ _id: userId }, { projection: { role: 1 } });
      roleCache.set(key, user?.role || null);
    }
    return roleCache.get(key);
  };

  // Every booking the notification's own text/link points at; more or fewer than one means "don't guess"
  const candidateBookings = async (notification) => {
    const hints = findBookingHints(notification);
    const found = new Map();
    const add = (booking) => booking && found.set(asId(booking._id), booking);

    for (const ref of hints.refs) add(await loadBooking({ bookingRef: ref }, `ref:${ref}`));
    for (const id of [...hints.ids, ...hints.linkIds]) {
      add(await loadBooking({ _id: new mongoose.Types.ObjectId(id) }, `id:${id}`));
    }
    for (const disputeId of hints.disputeIds) {
      const dispute = await disputes.findOne(
        { _id: new mongoose.Types.ObjectId(disputeId) },
        { projection: { property: 1 } }
      );
      if (dispute?.property && mongoose.isValidObjectId(dispute.property)) {
        add(await loadBooking({ _id: new mongoose.Types.ObjectId(asId(dispute.property)) }, `id:${asId(dispute.property)}`));
      }
    }
    return [...found.values()];
  };

  const query = {
    bookingId: { $in: [null] },
    $or: [
      { message: { $regex: 'GT-\\d{6}-[0-9A-Fa-f]{6}|#[a-fA-F0-9]{24}' } },
      { linkUrl: { $regex: 'booking|dispute-details|chat-details', $options: 'i' } }
    ]
  };

  const stats = { scanned: 0, updated: 0, ambiguousOrUnknown: 0, recipientMismatch: 0 };
  let ops = [];

  const flush = async () => {
    if (!ops.length) return;
    if (!dryRun) await notifications.bulkWrite(ops, { ordered: false });
    ops = [];
  };

  for await (const notification of notifications.find(query)) {
    stats.scanned++;

    const candidates = await candidateBookings(notification);
    if (candidates.length !== 1) {
      stats.ambiguousOrUnknown++;
      continue;
    }
    const booking = candidates[0];

    const role = await roleOf(notification.userId);
    const recipient = asId(notification.userId);
    const isParty = recipient === asId(booking.user) || recipient === (await vendorOf(booking));
    if (role !== 'admin' && !isParty) {
      stats.recipientMismatch++;
      continue;
    }

    const wasExtension = /booking-extend|extend-requests/i.test(notification.linkUrl || '');
    const $set = { bookingId: booking._id };
    // Admins keep their existing page (dispute, chat...); customers and vendors get the booking page
    if (role !== 'admin' || !notification.linkUrl) {
      $set.linkUrl = buildBookingLink({
        role: role === 'admin' ? 'admin' : recipient === asId(booking.user) ? 'customer' : 'vendor',
        bookingId: booking._id,
        status: booking.status,
        variant: wasExtension ? 'extension' : undefined
      });
    }

    ops.push({ updateOne: { filter: { _id: notification._id }, update: { $set } } });
    stats.updated++;
    if (ops.length >= BATCH_SIZE) await flush();
  }
  await flush();

  console.log(
    `${dryRun ? 'Would update' : 'Updated'} ${stats.updated} of ${stats.scanned} candidate notifications. ` +
      `Skipped: ${stats.ambiguousOrUnknown} with no single booking identifiable, ${stats.recipientMismatch} where the recipient is not part of the booking.`
  );
  await mongoose.disconnect();
}

migrate().catch((err) => {
  console.error(err);
  process.exit(1);
});
