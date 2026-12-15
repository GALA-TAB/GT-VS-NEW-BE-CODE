const DELIVERABLE_BOOKING_STATUSES = ['completed', 'booked'];

// Decides whether a chat message should be delivered to (and notify) the receiver.
// Messages without a moderation verdict (moderation service unconfigured or down)
// are delivered; only explicit blocks or unapproved flagged messages are held back.
const isMessageDeliverable = ({ alertResult, contentType, bookingId, bookingStatus }) => {
  if (contentType !== 'text') return true;

  const alert = alertResult?.alert;
  const isAllowed = alertResult?.isAllowed;

  if (isAllowed === 'False') return false;

  if (alert === 'True') {
    if (isAllowed !== 'True') return false;
    return !bookingId || DELIVERABLE_BOOKING_STATUSES.includes(bookingStatus);
  }

  return true;
};

module.exports = { isMessageDeliverable };
