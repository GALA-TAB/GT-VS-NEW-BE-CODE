  const express = require('express');
const {
  getallvendor,
  getVendorVerificationStatus,
  getVendorAllDocuments,
  getPendingDocumentRequests,
  getVerifiedDocumentsList,
  getCustomerVerifiedDocumentsList,
  getCustomerDocuments,
  startDiditSession,
  getDiditStatus,
  submitDriverLicense,
  getCustomerVerificationStatus,
  handleDiditWebhook
} = require('../controllers/KYCController');
const requireAuth = require('../middlewares/requireAuth');
const restrictTo = require('../middlewares/restrictTo');

const router = express.Router();

// =================Identity verification (Didit)================
// 1. Any signed-in user can start a hosted Didit session (optional identity
//    verification). The backend creates/resumes the session and hands back
//    its hosted `url` for the client to open (WebBrowser/WebView on mobile,
//    a redirect on web).
// 2. Didit's hosted flow captures the document + liveness/face-match itself
//    and reports the decision async via webhook (`/didit/webhook`), which
//    this backend verifies with the destination's HMAC secret.
// 3. The client polls `/didit/status` (or re-syncs on focus) to read the
//    latest known status for the signed-in user.
router.post('/didit/session', requireAuth, startDiditSession);
router.get('/didit/status', requireAuth, getDiditStatus);
// Public: authenticated via the Didit webhook HMAC signature, not a user session.
router.post('/didit/webhook', handleDiditWebhook);

// Second step of a customer's identity verification: a driver's license
// submission, only accepted once Didit has already approved them. See
// submitDriverLicense for why this is auto-approved with no admin review.
router.post('/driver-license', requireAuth, submitDriverLicense);
router.get('/customer-verification-status', requireAuth, getCustomerVerificationStatus);

router.get('/verification-status', requireAuth, restrictTo(["vendor"]), getVendorVerificationStatus);
router.get('/pending-document-requests', requireAuth, restrictTo(["admin"]), getPendingDocumentRequests);
// Every vendor with at least one submitted document (identification, business
// certificate, or EIN letter) — backs the admin "Verified Documents" tab.
router.get('/verified-documents', requireAuth, restrictTo(["admin"]), getVerifiedDocumentsList);
// Customers only (never vendors) — a separate admin view, since this is a
// different verification flow (Didit + driver's license, auto-approved).
router.get('/customer-verified-documents', requireAuth, restrictTo(["admin"]), getCustomerVerifiedDocumentsList);
// Every document one specific customer has submitted — mirrors
// vendor-documents/:vendorId below for the customer-only flow.
router.get('/customer-documents/:userId', requireAuth, restrictTo(["admin"]), getCustomerDocuments);
router.get('/vendor-documents/:vendorId', requireAuth, restrictTo(["admin"]), getVendorAllDocuments);
router.get('/',  getallvendor);

module.exports = router;
