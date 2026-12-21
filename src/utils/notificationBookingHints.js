const BOOKING_REF_PATTERN = /\bGT-\d{6}-[0-9A-F]{6}\b/gi;
const HEX_ID = '[a-f\\d]{24}';
// "booking #<id>" and the bare "#<id>" the older messages used
const MESSAGE_ID_PATTERN = new RegExp(`#(${HEX_ID})\\b`, 'gi');
// Detail pages that carry one booking id in the path
const LINK_BOOKING_PATTERN = new RegExp(
  `/(?:user-booking-details|booking-details|confirm-booking-details|cancelled-booking-details|complete-booking-details|rejected-booking-details|booking-extend/details|Admin-Booking-Details|chat-details)/(${HEX_ID})(?:[/?#]|$)`,
  'i'
);
const LINK_DISPUTE_PATTERN = new RegExp(`dispute-details\\?disputeId=(${HEX_ID})`, 'i');

const unique = (values) => [...new Set(values)];

// Everything in an old notification that points at a booking. More than one distinct hint of a kind
// means the notification can't be tied to one booking, so callers should treat it as ambiguous.
const findBookingHints = ({ message = '', linkUrl = '' }) => ({
  refs: unique((String(message).match(BOOKING_REF_PATTERN) || []).map((ref) => ref.toUpperCase())),
  ids: unique([...String(message).matchAll(MESSAGE_ID_PATTERN)].map((m) => m[1].toLowerCase())),
  linkIds: unique([String(linkUrl).match(LINK_BOOKING_PATTERN)?.[1]?.toLowerCase()].filter(Boolean)),
  disputeIds: unique([String(linkUrl).match(LINK_DISPUTE_PATTERN)?.[1]?.toLowerCase()].filter(Boolean))
});

module.exports = { findBookingHints };
