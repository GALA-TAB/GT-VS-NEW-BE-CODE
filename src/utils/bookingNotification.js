// Vendor detail pages by booking status (all of them take the booking id)
const VENDOR_STATUS_PATHS = {
  pending: 'booking-details',
  booked: 'confirm-booking-details',
  completed: 'complete-booking-details',
  canceled: 'cancelled-booking-details',
  rejected: 'rejected-booking-details'
};

// Callers can force a page when the booking status alone doesn't say which one fits the event
const VENDOR_VARIANT_PATHS = {
  request: 'booking-details',
  confirmed: 'confirm-booking-details',
  completed: 'complete-booking-details',
  canceled: 'cancelled-booking-details',
  rejected: 'rejected-booking-details',
  extension: 'booking-extend/details'
};

const toBookingId = (value) => {
  if (!value) return null;
  const raw = value._id || value;
  const id = String(raw);
  return /^[a-f\d]{24}$/i.test(id) ? id : null;
};

const toQueryString = (query) => {
  if (!query) return '';
  const text = typeof query === 'string' ? query.replace(/^\?/, '') : new URLSearchParams(query).toString();
  return text ? `?${text}` : '';
};

// Detail page of one booking for the person receiving the notification
const buildBookingLink = ({ role, bookingId, status, variant, query }) => {
  const id = toBookingId(bookingId);
  if (!id) return '';
  const suffix = toQueryString(query);
  // The dispute page is opened by dispute id (passed in the query), not by booking id
  if (variant === 'dispute') {
    const dashboard = role === 'vendor' ? 'vendor' : role === 'admin' ? 'admin' : 'user';
    return `/${dashboard}-dashboard/dispute-details${suffix}`;
  }
  if (role === 'vendor') {
    const page = VENDOR_VARIANT_PATHS[variant] || VENDOR_STATUS_PATHS[status] || 'booking-details';
    return `/vendor-dashboard/${page}/${id}${suffix}`;
  }
  if (role === 'admin') {
    return `/admin-dashboard/Admin-Booking-Details/${id}${suffix}`;
  }
  return `/user-dashboard/user-booking-details/${id}${suffix}`;
};

// Puts the booking reference in the text so clients that ignore bookingId can still identify the booking
const withBookingReference = (message, { bookingId, bookingRef, title }) => {
  const text = String(message || '');
  const id = toBookingId(bookingId);
  if (!bookingRef || text.includes(bookingRef)) return text;
  if (id && text.includes(`#${id}`)) return text.split(`#${id}`).join(bookingRef);
  const label = title ? `Booking ${bookingRef} ("${title}")` : `Booking ${bookingRef}`;
  return `${label}: ${text}`;
};

const defaultLoadBooking = async (bookingId) => {
  const Booking = require('../models/Bookings');
  return Booking.findById(bookingId).select('bookingRef status service').populate('service', 'title').lean();
};

// Works out everything a notification needs from the booking it is about.
// The deep link is always built for customers and vendors; for admins an explicit linkUrl wins.
const resolveBookingNotification = async ({
  bookingId,
  role,
  message,
  linkUrl,
  linkVariant,
  linkQuery,
  loadBooking = defaultLoadBooking
}) => {
  const id = toBookingId(bookingId);
  if (!id) return { bookingId: null, message, linkUrl };

  let booking = null;
  try {
    booking = await loadBooking(id);
  } catch (error) {
    console.error('Could not load booking for notification:', id, error.message);
  }

  const builtLink = buildBookingLink({
    role,
    bookingId: id,
    status: booking?.status,
    variant: linkVariant,
    query: linkQuery
  });
  const keepExplicitLink = role === 'admin' && linkUrl;

  return {
    bookingId: id,
    message: booking?.bookingRef
      ? withBookingReference(message, {
          bookingId: id,
          bookingRef: booking.bookingRef,
          title: booking.service?.title
        })
      : message,
    linkUrl: keepExplicitLink ? linkUrl : builtLink
  };
};

module.exports = {
  buildBookingLink,
  resolveBookingNotification,
  toBookingId,
  withBookingReference
};
