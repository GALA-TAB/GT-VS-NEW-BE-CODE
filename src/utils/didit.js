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

// Reduces Didit's V3 decision object (id_verifications[], liveness_checks[],
// face_matches[], aml_screenings[], each carrying its own warnings[]) to a
// stable shape for the admin review UI. Admins see the full submission here
// — extracted PII (name, date of birth, document number, nationality,
// address) and AML hit detail — the same way other submitted documents
// (business certificate, EIN letter, driver's license) are reviewed in
// full. Document/selfie image URLs are deliberately NOT read from here:
// Didit's own URLs are presigned and expire quickly, so those are
// downloaded once and re-hosted instead (see persistDiditMedia in
// KYCController and DiditVerification.frontImageUrl/backImageUrl/selfieImageUrl).
function summarizeDiditDecision(decision) {
  if (!decision || typeof decision !== 'object') return null;

  const firstOf = (arr) => (Array.isArray(arr) && arr.length ? arr[0] : null);

  const idVerification = firstOf(decision.id_verifications);
  const faceMatch = firstOf(decision.face_matches);
  const livenessCheck = firstOf(decision.liveness_checks);
  const amlScreening = firstOf(decision.aml_screenings);

  const warnings = [idVerification, faceMatch, livenessCheck, amlScreening]
    .flatMap((feature) => (Array.isArray(feature?.warnings) ? feature.warnings : []))
    .map((warning) => ({
      feature: warning.feature,
      risk: warning.risk,
      severity: warning.log_type,
      description: warning.short_description
    }));

  return {
    idVerification: idVerification
      ? {
          status: idVerification.status,
          documentType: idVerification.document_type,
          issuingCountry: idVerification.issuing_state_name || idVerification.issuing_state || null,
          fullName: idVerification.full_name ?? null,
          dateOfBirth: idVerification.date_of_birth ?? null,
          documentNumber: idVerification.document_number ?? null,
          nationality: idVerification.nationality ?? null,
          address: idVerification.formatted_address || idVerification.address || null,
          expirationDate: idVerification.expiration_date ?? null
        }
      : null,
    faceMatch: faceMatch ? { status: faceMatch.status, score: faceMatch.score ?? null } : null,
    livenessCheck: livenessCheck ? { status: livenessCheck.status, score: livenessCheck.score ?? null } : null,
    amlScreening: amlScreening
      ? {
          status: amlScreening.status,
          totalHits: amlScreening.total_hits ?? null,
          hits: (Array.isArray(amlScreening.hits) ? amlScreening.hits : []).map((hit) => ({
            name: hit.caption ?? null,
            matchScore: hit.match_score ?? null,
            riskScore: hit.risk_score ?? null,
            datasets: Array.isArray(hit.datasets) ? hit.datasets : [],
            reviewStatus: hit.review_status ?? null,
            url: hit.url ?? null
          }))
        }
      : null,
    warnings
  };
}

// Pulls the presigned media URLs straight off a decision object: the
// document front/back captured during the ID step, and the live selfie
// captured during liveness. These URLs expire quickly (Didit's own
// guidance is "download promptly, never persist the URL"), so callers must
// download the bytes immediately (see downloadDiditMedia) rather than
// storing what this returns.
function extractDiditMediaUrls(decision) {
  if (!decision || typeof decision !== 'object') return { frontImageUrl: null, backImageUrl: null, selfieImageUrl: null };

  const idVerification = Array.isArray(decision.id_verifications) ? decision.id_verifications[0] : null;
  const livenessCheck = Array.isArray(decision.liveness_checks) ? decision.liveness_checks[0] : null;

  return {
    frontImageUrl: idVerification?.front_image ?? null,
    backImageUrl: idVerification?.back_image ?? null,
    selfieImageUrl: livenessCheck?.reference_image ?? null
  };
}

// Downloads one of Didit's presigned media URLs so the caller can re-host
// the bytes in its own storage before the URL expires. Returns null for a
// missing URL or a failed fetch — the caller treats that the same as the
// document not having that image, instead of failing the whole webhook.
async function downloadDiditMedia(url) {
  if (!url) return null;
  try {
    const response = await fetch(url);
    if (!response.ok) return null;
    const contentType = response.headers.get('content-type') || 'image/jpeg';
    const arrayBuffer = await response.arrayBuffer();
    return { buffer: Buffer.from(arrayBuffer), contentType };
  } catch {
    return null;
  }
}

module.exports = {
  createDiditSession,
  getDiditDecision,
  verifyDiditWebhook,
  normalizeDiditStatus,
  summarizeDiditDecision,
  extractDiditMediaUrls,
  downloadDiditMedia,
  DIDIT_WORKFLOW_ID
};
