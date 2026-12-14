const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.DIDIT_WEBHOOK_SECRET = 'test-secret';
// eslint-disable-next-line global-require
const { verifyDiditWebhook, normalizeDiditStatus, summarizeDiditDecision } = require('./didit');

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

test('summarizeDiditDecision returns null for a missing or non-object decision', () => {
  assert.equal(summarizeDiditDecision(null), null);
  assert.equal(summarizeDiditDecision(undefined), null);
  assert.equal(summarizeDiditDecision('not an object'), null);
});

test('summarizeDiditDecision extracts the first instance of each feature plus flattened warnings', () => {
  const decision = {
    id_verifications: [
      {
        status: 'Approved',
        document_type: 'Passport',
        issuing_state_name: 'Spain',
        document_number: 'AB1234567', // must not appear in the summary
        full_name: 'María García López', // must not appear in the summary
        warnings: [
          {
            feature: 'ID_VERIFICATION',
            risk: 'DOCUMENT_EXPIRED',
            log_type: 'warning',
            short_description: 'Document expired'
          }
        ]
      }
    ],
    face_matches: [{ status: 'Approved', score: 0.94 }],
    liveness_checks: [{ status: 'Approved', score: 0.98 }],
    aml_screenings: [{ status: 'Approved', total_hits: 0 }]
  };

  const summary = summarizeDiditDecision(decision);

  assert.deepEqual(summary.idVerification, {
    status: 'Approved',
    documentType: 'Passport',
    issuingCountry: 'Spain'
  });
  assert.deepEqual(summary.faceMatch, { status: 'Approved', score: 0.94 });
  assert.deepEqual(summary.livenessCheck, { status: 'Approved', score: 0.98 });
  assert.deepEqual(summary.amlScreening, { status: 'Approved', totalHits: 0 });
  assert.deepEqual(summary.warnings, [
    { feature: 'ID_VERIFICATION', risk: 'DOCUMENT_EXPIRED', severity: 'warning', description: 'Document expired' }
  ]);
  assert.equal(JSON.stringify(summary).includes('AB1234567'), false);
  assert.equal(JSON.stringify(summary).includes('García'), false);
});

test('summarizeDiditDecision tolerates features that never ran', () => {
  const summary = summarizeDiditDecision({ id_verifications: [{ status: 'Declined' }] });
  assert.deepEqual(summary.idVerification, { status: 'Declined', documentType: undefined, issuingCountry: null });
  assert.equal(summary.faceMatch, null);
  assert.equal(summary.livenessCheck, null);
  assert.equal(summary.amlScreening, null);
  assert.deepEqual(summary.warnings, []);
});
