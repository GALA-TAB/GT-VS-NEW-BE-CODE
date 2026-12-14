const { Schema, model } = require('mongoose');

// A customer's (non-vendor) driver's license submission — the second step of
// their identity verification, required after Didit already approved them.
// Auto-approved on submission: the acknowledgement checkbox plus an already
// -approved Didit result are enough on their own, so there's no pending/
// rejected state or admin review queue here, unlike BusinessCertificate/
// TaxForum.
const CustomerLicenseVerificationSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    frontImageUrl: { type: String, required: true },
    backImageUrl: { type: String, required: true },
    acknowledgedAt: { type: Date, required: true }
  },
  { timestamps: true }
);

module.exports = model('CustomerLicenseVerification', CustomerLicenseVerificationSchema);
