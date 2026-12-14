const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.DIDIT_WEBHOOK_SECRET = 'test-secret';
// eslint-disable-next-line global-require
const { verifyDiditWebhook, normalizeDiditStatus } = require('./didit');

function sign(body, secret = process.env.DIDIT_WEBHOOK_SECRET) {
  return crypto.createHmac('sha256', secret).update(body).digest('hex');
}

test('normalizeDiditStatus maps Didit statuses to the pending/approved/rejected vocabulary', () => {
  assert.equal(normalizeDiditStatus('Approved'), 'approved');
  assert.equal(normalizeDiditStatus('Declined'), 'rejected');
  assert.equal(normalizeDiditStatus('In Review'), 'pending');
  assert.equal(normalizeDiditStatus('Resubmitted'), 'pending');
  assert.equal(normalizeDiditStatus('Awaiting User'), 'pending');
  assert.equal(normalizeDiditStatus('In Progress'), 'in_progress');
  assert.equal(normalizeDiditStatus('Abandoned'), 'abandoned');
  assert.equal(normalizeDiditStatus('Expired'), 'expired');
  assert.equal(normalizeDiditStatus('Kyc Expired'), 'expired');
  assert.equal(normalizeDiditStatus('Not Started'), null);
  assert.equal(normalizeDiditStatus('Some Unknown Status'), null);
});

test('verifyDiditWebhook accepts a correctly signed, fresh payload', () => {
  const rawBody = Buffer.from(JSON.stringify({ status: 'Approved' }));
  const timestamp = Math.floor(Date.now() / 1000);
  const isValid = verifyDiditWebhook({
    rawBody,
    signature: sign(rawBody),
    timestamp
  });
  assert.equal(isValid, true);
});

test('verifyDiditWebhook rejects a tampered body', () => {
  const rawBody = Buffer.from(JSON.stringify({ status: 'Approved' }));
  const signature = sign(rawBody);
  const tamperedBody = Buffer.from(JSON.stringify({ status: 'Declined' }));
  const isValid = verifyDiditWebhook({
    rawBody: tamperedBody,
    signature,
    timestamp: Math.floor(Date.now() / 1000)
  });
  assert.equal(isValid, false);
});

test('verifyDiditWebhook rejects a stale timestamp (replay protection)', () => {
  const rawBody = Buffer.from(JSON.stringify({ status: 'Approved' }));
  const staleTimestamp = Math.floor(Date.now() / 1000) - 600; // 10 minutes old
  const isValid = verifyDiditWebhook({
    rawBody,
    signature: sign(rawBody),
    timestamp: staleTimestamp
  });
  assert.equal(isValid, false);
});

test('verifyDiditWebhook accepts the previous secret right after rotation', () => {
  const rawBody = Buffer.from(JSON.stringify({ status: 'Approved' }));
  const timestamp = Math.floor(Date.now() / 1000);
  const isValid = verifyDiditWebhook({
    rawBody,
    signature: sign(rawBody, 'wrong-secret'),
    previousSignature: sign(rawBody, 'test-secret'),
    timestamp
  });
  assert.equal(isValid, true);
});

test('verifyDiditWebhook rejects when signature/timestamp are missing', () => {
  const rawBody = Buffer.from(JSON.stringify({ status: 'Approved' }));
  assert.equal(verifyDiditWebhook({ rawBody, signature: null, timestamp: Math.floor(Date.now() / 1000) }), false);
  assert.equal(verifyDiditWebhook({ rawBody, signature: sign(rawBody), timestamp: null }), false);
});
