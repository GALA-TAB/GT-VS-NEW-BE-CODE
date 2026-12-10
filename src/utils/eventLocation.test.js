const test = require('node:test');
const assert = require('node:assert/strict');
const { sanitizeEventLocation, formatEventLocation } = require('./eventLocation');

test('returns null when nothing usable was sent', () => {
  assert.equal(sanitizeEventLocation(null), null);
  assert.equal(sanitizeEventLocation('x'), null);
  assert.equal(sanitizeEventLocation({ address: '  ', notes: 'gate code 1234' }), null);
});

test('trims, caps lengths and keeps coordinates', () => {
  const location = sanitizeEventLocation({
    address: '  12 Main St ',
    city: 'Houston',
    state: 'TX',
    postalCode: '77001',
    latitude: '29.76',
    longitude: -95.36,
    notes: 'x'.repeat(900),
    source: 'venue'
  });
  assert.equal(location.address, '12 Main St');
  assert.equal(location.notes.length, 500);
  assert.equal(location.latitude, 29.76);
  assert.equal(location.longitude, -95.36);
  assert.equal(location.source, 'venue');
});

test('unknown sources are stored as customer-entered', () => {
  assert.equal(sanitizeEventLocation({ address: '1 A St', source: 'admin' }).source, 'customer');
});

test('formats a single-line address and skips blanks', () => {
  assert.equal(
    formatEventLocation({ address: '12 Main St', city: 'Houston', state: '', postalCode: '77001' }),
    '12 Main St, Houston, 77001'
  );
  assert.equal(formatEventLocation(null), '');
});
