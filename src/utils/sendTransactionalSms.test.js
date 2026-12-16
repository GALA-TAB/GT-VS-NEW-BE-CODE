const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluate, sendTransactionalSms } = require('./sendTransactionalSms');
const { toE164 } = require('./smsConsent');

const user = {
  _id: 'u1',
  contact: '+12125550123',
  notificationPreferences: { categories: { bookings: { sms: true }, messages: { sms: true } } }
};

const makeDeps = (over = {}) => {
  const calls = { sent: [], logs: [], optOuts: [] };
  const deps = {
    isProductionEnabled: () => true,
    toE164,
    reconcilePhoneChange: async () => {},
    findConsent: async () => ({ _id: 'c1', status: 'opted_in', consentedAt: new Date('2026-01-01'), providerOptedOut: false }),
    getOptOutStatus: async () => ({ optedOut: false, at: null }),
    applyProviderOptOut: async (p) => calls.optOuts.push(p),
    setProviderOptedOut: async () => {},
    sendSms: async (to, text) => {
      calls.sent.push({ to, text });
      return { messageId: 'm1' };
    },
    createLog: async (doc) => {
      if (calls.logs.some((l) => l.dedupeSlot === doc.dedupeSlot)) throw Object.assign(new Error('dup'), { code: 11000 });
      calls.logs.push(doc);
      return { _id: `log${calls.logs.length}` };
    },
    updateLog: async () => {},
    ...over
  };
  return { deps, calls };
};

test('toE164 normalizes valid numbers and rejects invalid ones', () => {
  assert.equal(toE164('(212) 555-0123'), '+12125550123');
  assert.equal(toE164('+1 212 555 0123'), '+12125550123');
  assert.equal(toE164('12345'), null);
  assert.equal(toE164(undefined), null);
});

test('sends a booking SMS to an opted-in user', async () => {
  const { deps, calls } = makeDeps();
  const r = await sendTransactionalSms({ user, category: 'bookings', text: 'Your booking is confirmed' }, deps);
  assert.equal(r.sent, true);
  assert.deepEqual(calls.sent, [{ to: '+12125550123', text: 'Gala Tab: Your booking is confirmed' }]);
});

test('blocks users without consent, without a valid phone, or when SMS is not enabled', async () => {
  const noConsent = makeDeps({ findConsent: async () => null });
  assert.equal((await evaluate({ user, category: 'bookings' }, noConsent.deps)).reason, 'no_consent');

  const stopped = makeDeps({ findConsent: async () => ({ status: 'opted_out' }) });
  assert.equal((await evaluate({ user, category: 'bookings' }, stopped.deps)).reason, 'no_consent');

  const { deps } = makeDeps();
  assert.equal((await evaluate({ user: { ...user, contact: 'abc' }, category: 'bookings' }, deps)).reason, 'invalid_phone');

  const off = makeDeps({ isProductionEnabled: () => false });
  assert.equal((await evaluate({ user, category: 'bookings' }, off.deps)).reason, 'sms_not_enabled');
});

test('never sends outside the registered booking use case', async () => {
  const { deps, calls } = makeDeps();
  const r = await sendTransactionalSms({ user, category: 'messages', text: 'New chat message' }, deps);
  assert.equal(r.reason, 'outside_registered_use_case');
  assert.equal(calls.sent.length, 0);
});

test('respects the user category and mute settings', async () => {
  const { deps } = makeDeps();
  const off = { ...user, notificationPreferences: { categories: { bookings: { sms: false } } } };
  assert.equal((await evaluate({ user: off, category: 'bookings' }, deps)).allowed, false);
  const muted = { ...user, notificationPreferences: { muteAll: true, categories: { bookings: { sms: true } } } };
  assert.equal((await evaluate({ user: muted, category: 'bookings' }, deps)).reason, 'muted');
});

test('a provider STOP after consent syncs locally and blocks sending', async () => {
  const { deps, calls } = makeDeps({ getOptOutStatus: async () => ({ optedOut: true, at: new Date('2026-06-01') }) });
  const r = await sendTransactionalSms({ user, category: 'bookings', text: 'x' }, deps);
  assert.equal(r.reason, 'provider_opted_out');
  assert.deepEqual(calls.optOuts, ['+12125550123']);
  assert.equal(calls.sent.length, 0);
});

test('an older provider block pauses delivery without revoking consent', async () => {
  const { deps, calls } = makeDeps({ getOptOutStatus: async () => ({ optedOut: true, at: new Date('2025-06-01') }) });
  const r = await sendTransactionalSms({ user, category: 'bookings', text: 'x' }, deps);
  assert.equal(r.reason, 'provider_opted_out');
  assert.equal(calls.optOuts.length, 0);
});

test('fails closed when the provider cannot be checked', async () => {
  const { deps, calls } = makeDeps({ getOptOutStatus: async () => { throw new Error('denied'); } });
  const r = await sendTransactionalSms({ user, category: 'bookings', text: 'x' }, deps);
  assert.equal(r.reason, 'provider_check_failed');
  assert.equal(calls.sent.length, 0);
});

test('suppresses duplicate notifications', async () => {
  const { deps, calls } = makeDeps();
  const args = { user, category: 'bookings', text: 'Your booking is confirmed' };
  assert.equal((await sendTransactionalSms(args, deps)).sent, true);
  assert.equal((await sendTransactionalSms(args, deps)).reason, 'duplicate');
  assert.equal(calls.sent.length, 1);
});
