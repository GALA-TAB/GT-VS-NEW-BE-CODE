const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { buildBookingLink, resolveBookingNotification, withBookingReference } = require('./bookingNotification');
const { findBookingHints } = require('./notificationBookingHints');

const BOOKING_ID = '64b7f0f2a1b2c3d4e5f60718';
const REF = 'GT-202612-A1B2C3';

const loadBooking = (overrides = {}) => async () => ({
  bookingRef: REF,
  status: 'booked',
  service: { title: 'Rooftop Venue' },
  ...overrides
});

test('customers and vendors get the detail page of the booking', () => {
  assert.equal(
    buildBookingLink({ role: 'customer', bookingId: BOOKING_ID }),
    `/user-dashboard/user-booking-details/${BOOKING_ID}`
  );
  assert.equal(
    buildBookingLink({ role: 'vendor', bookingId: BOOKING_ID, status: 'pending' }),
    `/vendor-dashboard/booking-details/${BOOKING_ID}`
  );
  assert.equal(
    buildBookingLink({ role: 'vendor', bookingId: BOOKING_ID, status: 'canceled' }),
    `/vendor-dashboard/cancelled-booking-details/${BOOKING_ID}`
  );
  assert.equal(
    buildBookingLink({ role: 'vendor', bookingId: BOOKING_ID, status: 'booked', variant: 'extension' }),
    `/vendor-dashboard/booking-extend/details/${BOOKING_ID}`
  );
});

test('dispute notifications open the dispute page of the recipient', () => {
  const query = { disputeId: 'd1' };
  assert.equal(
    buildBookingLink({ role: 'customer', bookingId: BOOKING_ID, variant: 'dispute', query }),
    '/user-dashboard/dispute-details?disputeId=d1'
  );
  assert.equal(
    buildBookingLink({ role: 'vendor', bookingId: BOOKING_ID, variant: 'dispute', query }),
    '/vendor-dashboard/dispute-details?disputeId=d1'
  );
});

test('query params the page needs are kept and an invalid id gives no link', () => {
  assert.equal(
    buildBookingLink({ role: 'customer', bookingId: BOOKING_ID, query: { chatId: 'c1' } }),
    `/user-dashboard/user-booking-details/${BOOKING_ID}?chatId=c1`
  );
  assert.equal(buildBookingLink({ role: 'customer', bookingId: 'nope' }), '');
});

test('the booking reference is added to the message once', () => {
  const info = { bookingId: BOOKING_ID, bookingRef: REF, title: 'Rooftop Venue' };
  assert.equal(
    withBookingReference('Your booking was canceled.', info),
    `Booking ${REF} ("Rooftop Venue"): Your booking was canceled.`
  );
  assert.equal(withBookingReference(`Booking ${REF} was canceled.`, info), `Booking ${REF} was canceled.`);
  assert.equal(
    withBookingReference(`Payout for booking #${BOOKING_ID} is ready.`, info),
    `Payout for booking ${REF} is ready.`
  );
});

test('resolving a booking notification fills bookingId, message and link per recipient', async () => {
  const customer = await resolveBookingNotification({
    bookingId: BOOKING_ID,
    role: 'customer',
    message: 'Your booking has been confirmed.',
    linkUrl: '/user-dashboard/user-booking?tab=5',
    loadBooking: loadBooking()
  });
  assert.equal(customer.bookingId, BOOKING_ID);
  assert.equal(customer.linkUrl, `/user-dashboard/user-booking-details/${BOOKING_ID}`);
  assert.match(customer.message, new RegExp(`^Booking ${REF} \\("Rooftop Venue"\\): `));

  const vendor = await resolveBookingNotification({
    bookingId: BOOKING_ID,
    role: 'vendor',
    message: 'Booking has been canceled.',
    loadBooking: loadBooking({ status: 'canceled' })
  });
  assert.equal(vendor.linkUrl, `/vendor-dashboard/cancelled-booking-details/${BOOKING_ID}`);

  const admin = await resolveBookingNotification({
    bookingId: BOOKING_ID,
    role: 'admin',
    message: 'Chat alert',
    linkUrl: `/admin-dashboard/chat-details/${BOOKING_ID}`,
    loadBooking: loadBooking()
  });
  assert.equal(admin.linkUrl, `/admin-dashboard/chat-details/${BOOKING_ID}`);
  assert.equal(admin.bookingId, BOOKING_ID);
});

test('notifications without a booking are left alone', async () => {
  const result = await resolveBookingNotification({
    role: 'vendor',
    message: 'New review',
    linkUrl: '/vendor-dashboard/calendar',
    loadBooking: async () => assert.fail('should not look up a booking')
  });
  assert.deepEqual(result, { bookingId: null, message: 'New review', linkUrl: '/vendor-dashboard/calendar' });
});

test('a booking that cannot be loaded still keeps its id and link', async () => {
  const result = await resolveBookingNotification({
    bookingId: BOOKING_ID,
    role: 'customer',
    message: 'Hello',
    loadBooking: async () => {
      throw new Error('db down');
    }
  });
  assert.equal(result.bookingId, BOOKING_ID);
  assert.equal(result.message, 'Hello');
  assert.equal(result.linkUrl, `/user-dashboard/user-booking-details/${BOOKING_ID}`);
});

test('old notifications are matched by reference, #id, booking link or dispute link', () => {
  const hints = findBookingHints({
    message: `Payout for booking #${BOOKING_ID} (${REF.toLowerCase()}) released`,
    linkUrl: `/vendor-dashboard/confirm-booking-details/${BOOKING_ID}`
  });
  assert.deepEqual(hints.refs, [REF]);
  assert.deepEqual(hints.ids, [BOOKING_ID]);
  assert.deepEqual(hints.linkIds, [BOOKING_ID]);

  const dispute = findBookingHints({ linkUrl: '/user-dashboard/dispute-details?disputeId=64b7f0f2a1b2c3d4e5f60719' });
  assert.deepEqual(dispute.disputeIds, ['64b7f0f2a1b2c3d4e5f60719']);

  const listPage = findBookingHints({ message: 'Booking Extension Request', linkUrl: '/vendor-dashboard/extend-requests' });
  assert.deepEqual([listPage.refs, listPage.ids, listPage.linkIds, listPage.disputeIds], [[], [], [], []]);
});

test('sendNotification saves bookingId and the deep link for customer and vendor', async () => {
  const saved = [];
  const users = {
    customer1: { _id: 'customer1', role: 'customer' },
    vendor1: { _id: 'vendor1', role: 'vendor' }
  };

  class FakeNotification {
    constructor(data) {
      Object.assign(this, data);
    }
    async save() {
      if (!saved.includes(this)) saved.push(this);
    }
  }

  const stub = (relative, exports) => {
    const resolved = require.resolve(path.join(__dirname, relative));
    require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
  };
  stub('../models/Notification', FakeNotification);
  stub('../models/NotificationPermission', {});
  stub('../models/users/User', { findById: async (id) => users[id] });
  stub('../models/Bookings', {
    findById: () => ({
      select: () => ({
        populate: () => ({
          lean: async () => ({ bookingRef: REF, status: 'canceled', service: { title: 'Rooftop Venue' } })
        })
      })
    })
  });
  stub('./email', class {});
  stub('./sendTransactionalSms', { sendTransactionalSms: async () => {} });
  stub('./socket', {
    getIO: () => ({ sockets: { adapter: { rooms: new Map() } }, to: () => ({ emit() {} }) })
  });
  delete require.cache[require.resolve('./storeNotification')];
  const sendNotification = require('./storeNotification');

  await sendNotification({
    userId: 'customer1',
    title: 'Booking Canceled',
    message: 'Your booking has been canceled.',
    type: 'booking',
    bookingId: BOOKING_ID,
    email: false
  });
  await sendNotification({
    userId: 'vendor1',
    title: 'Booking Canceled',
    message: 'Booking has been canceled.',
    type: 'booking',
    bookingId: BOOKING_ID,
    email: false
  });

  const [forCustomer, forVendor] = saved;
  assert.equal(forCustomer.bookingId, BOOKING_ID);
  assert.equal(forCustomer.linkUrl, `/user-dashboard/user-booking-details/${BOOKING_ID}`);
  assert.ok(forCustomer.message.includes(REF));
  assert.equal(forVendor.bookingId, BOOKING_ID);
  assert.equal(forVendor.linkUrl, `/vendor-dashboard/cancelled-booking-details/${BOOKING_ID}`);
  assert.ok(forVendor.message.includes(REF));
});
