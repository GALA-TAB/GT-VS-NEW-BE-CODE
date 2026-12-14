const crypto = require('crypto');
const { fetch } = require('cross-fetch');

const DIDIT_BASE_URL = process.env.DIDIT_BASE_URL || 'https://verification.didit.me';
const { DIDIT_API_KEY, DIDIT_WORKFLOW_ID, DIDIT_WEBHOOK_SECRET } = process.env;

// Starts (or resumes) a Didit hosted verification session for a user.
// Passing the same vendor_data again returns the still-unfinished session
// instead of creating a duplicate one (Didit's own behavior for User
// Verification workflows).
async function createDiditSession({ userId, callback }) {
  if (!DIDIT_API_KEY || !DIDIT_WORKFLOW_ID) {
    throw new Error('Didit is not configured (missing DIDIT_API_KEY or DIDIT_WORKFLOW_ID)');
  }

  const response = await fetch(`${DIDIT_BASE_URL}/v3/session/`, {
    method: 'POST',
    headers: {
      'x-api-key': DIDIT_API_KEY,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      workflow_id: DIDIT_WORKFLOW_ID,
      vendor_data: userId.toString(),
      callback
    })
  });

  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(data?.message || `Didit session creation failed (${response.status})`);
  }
  return data;
}

// Fallback for when a webhook is missed or delivery order is unclear:
// re-fetch the authoritative decision directly from Didit.
async function getDiditDecision(sessionId) {
  if (!DIDIT_API_KEY) {
    throw new Error('Didit is not configured (missing DIDIT_API_KEY)');
  }

  const response = await fetch(`${DIDIT_BASE_URL}/v3/session/${sessionId}/decision/`, {
    headers: { 'x-api-key': DIDIT_API_KEY }
  });

  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(data?.message || `Didit decision fetch failed (${response.status})`);
  }
  return data;
}

function timingSafeEqualHex(expectedHex, givenHex) {
  const expected = Buffer.from(expectedHex, 'utf8');
  const given = Buffer.from(givenHex, 'utf8');
  if (expected.length !== given.length) return false;
  return crypto.timingSafeEqual(expected, given);
}

// Verifies a Didit webhook using X-Signature (HMAC-SHA256 over the exact
// raw request bytes) plus a fresh X-Timestamp, per Didit's webhook docs.
// `rawBody` must be the untouched Buffer captured before any JSON
// re-encoding (see the express.raw() middleware on the webhook route).
function verifyDiditWebhook({ rawBody, signature, previousSignature, timestamp }) {
  if (!DIDIT_WEBHOOK_SECRET || !signature || !timestamp || !rawBody) return false;

  const ageSeconds = Math.abs(Date.now() / 1000 - Number(timestamp));
  if (!Number.isFinite(ageSeconds) || ageSeconds > 300) return false;

  const expected = crypto.createHmac('sha256', DIDIT_WEBHOOK_SECRET).update(rawBody).digest('hex');
  if (timingSafeEqualHex(expected, signature)) return true;
  if (previousSignature && timingSafeEqualHex(expected, previousSignature)) return true;
  return false;
}

// Normalizes Didit's exact, case-sensitive status strings down to the
// lowercase pending/approved/rejected/abandoned vocabulary the rest of the
// app (and its StatusPill components) already use for document review.
function normalizeDiditStatus(status) {
  switch (status) {
    case 'Approved':
      return 'approved';
    case 'Declined':
      return 'rejected';
    case 'In Review':
    case 'Resubmitted':
    case 'Awaiting User':
      return 'pending';
    case 'In Progress':
      return 'in_progress';
    case 'Abandoned':
      return 'abandoned';
    case 'Expired':
    case 'Kyc Expired':
      return 'expired';
    case 'Not Started':
    default:
      return null;
  }
}

module.exports = {
  createDiditSession,
  getDiditDecision,
  verifyDiditWebhook,
  normalizeDiditStatus,
  DIDIT_WORKFLOW_ID
};
