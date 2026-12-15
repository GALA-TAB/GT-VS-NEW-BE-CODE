const test = require('node:test');
const assert = require('node:assert/strict');
const { isMessageDeliverable } = require('./messageDelivery');

const base = { contentType: 'text', bookingId: null, bookingStatus: undefined };

test('delivers text when no moderation verdict is available', () => {
  assert.equal(isMessageDeliverable({ ...base, alertResult: undefined }), true);
  assert.equal(isMessageDeliverable({ ...base, alertResult: {} }), true);
  assert.equal(isMessageDeliverable({ ...base, alertResult: { alert: 'False', message: '' } }), true);
});

test('delivers approved text and holds back blocked text', () => {
  assert.equal(
    isMessageDeliverable({ ...base, alertResult: { alert: 'False', isAllowed: 'True' } }),
    true
  );
  assert.equal(
    isMessageDeliverable({ ...base, alertResult: { alert: 'False', isAllowed: 'False' } }),
    false
  );
});

test('flagged text needs approval, and booking chats also need a booked/completed booking', () => {
  const flagged = { alert: 'True', isAllowed: 'True' };
  assert.equal(isMessageDeliverable({ ...base, alertResult: { alert: 'True' } }), false);
  assert.equal(isMessageDeliverable({ ...base, alertResult: flagged }), true);
  assert.equal(
    isMessageDeliverable({ ...base, alertResult: flagged, bookingId: 'b1', bookingStatus: 'pending' }),
    false
  );
  assert.equal(
    isMessageDeliverable({ ...base, alertResult: flagged, bookingId: 'b1', bookingStatus: 'booked' }),
    true
  );
});

test('non-text messages are always delivered', () => {
  assert.equal(
    isMessageDeliverable({ ...base, contentType: 'image', alertResult: { isAllowed: 'False' } }),
    true
  );
});
