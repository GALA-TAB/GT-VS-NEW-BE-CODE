const Bookings = require('../models/Bookings');
const Payments = require('../models/Payment');
const PayHistory = require('../models/CustomerPayHistory');
// Registers the ServiceListing model used when populating booking services
require('../models/ServiceListing');

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// A booking only gets an escrow Payment row once it is completed. Until then the
// customer's charge exists only as a "Paid" record in the pay history, so surface
// those charges in the customer's payment history as pending/refunded entries.
const getPaidBookingEntries = async ({ userId, escrowStatus, search }) => {
  const records = await PayHistory.find({
    customerId: userId,
    bookingId: { $ne: null },
    status: { $in: ['Paid', 'Refunded'] }
  }).lean();

  const bookingIds = [...new Set(records.map((record) => String(record.bookingId)))];
  if (!bookingIds.length) return [];

  const withEscrow = new Set(
    (await Payments.find({ booking: { $in: bookingIds } }).select('booking').lean()).map((payment) =>
      String(payment.booking)
    )
  );

  const refundByBooking = new Map();
  for (const record of records) {
    if (record.status === 'Refunded') {
      const key = String(record.bookingId);
      const next = record.refundType === 'Partial' ? 'partial_refund' : 'refunded';
      // A full refund wins over a partial one
      if (refundByBooking.get(key) !== 'refunded') refundByBooking.set(key, next);
    }
  }

  const paidRecords = records.filter(
    (record) => record.status === 'Paid' && !withEscrow.has(String(record.bookingId))
  );
  if (!paidRecords.length) return [];

  const bookings = await Bookings.find({
    _id: { $in: [...new Set(paidRecords.map((record) => String(record.bookingId)))] }
  })
    .select('service')
    .populate({
      path: 'service',
      select: 'title generatedTitle vendorId',
      populate: { path: 'vendorId', select: 'firstName lastName' }
    })
    .lean();
  const bookingById = new Map(bookings.map((booking) => [String(booking._id), booking]));

  const searchRegex = search ? new RegExp(escapeRegex(search), 'i') : null;

  return paidRecords
    .map((record) => {
      const booking = bookingById.get(String(record.bookingId));
      if (!booking) return null;
      const vendor = booking.service?.vendorId;
      return {
        _id: record._id,
        amount: record.totalAmount,
        escrowStatus: refundByBooking.get(String(record.bookingId)) || 'held',
        createdAt: record.createdAt,
        vendorName: [vendor?.firstName, vendor?.lastName].filter(Boolean).join(' '),
        bookingDoc: {
          _id: booking._id,
          service: {
            _id: booking.service?._id,
            title: booking.service?.title,
            generatedTitle: booking.service?.generatedTitle
          }
        }
      };
    })
    .filter(Boolean)
    .filter((entry) => !escrowStatus || entry.escrowStatus === escrowStatus)
    .filter(
      (entry) =>
        !searchRegex ||
        [entry.vendorName, entry.bookingDoc.service.title, entry.bookingDoc.service.generatedTitle].some(
          (value) => value && searchRegex.test(value)
        )
    );
};

module.exports = { getPaidBookingEntries };
