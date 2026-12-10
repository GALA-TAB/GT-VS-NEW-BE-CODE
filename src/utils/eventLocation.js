// Where an event or service takes place. For a booking that includes a venue this is the venue's
// address; for a stand-alone non-venue vendor it is the address the customer entered.
const clean = (value, max = 200) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

const toCoordinate = (value) => {
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
};

const sanitizeEventLocation = (input) => {
  if (!input || typeof input !== 'object') return null;
  const location = {
    address: clean(input.address),
    city: clean(input.city, 100),
    state: clean(input.state, 100),
    postalCode: clean(input.postalCode, 20),
    country: clean(input.country, 100),
    notes: clean(input.notes, 500),
    latitude: toCoordinate(input.latitude),
    longitude: toCoordinate(input.longitude),
    source: input.source === 'venue' ? 'venue' : 'customer'
  };
  if (!location.address && !location.city && !location.state && !location.postalCode) {
    return null;
  }
  return location;
};

const formatEventLocation = (location) =>
  location
    ? [location.address, location.city, location.state, location.postalCode, location.country]
        .filter(Boolean)
        .join(', ')
    : '';

module.exports = { sanitizeEventLocation, formatEventLocation };
