const { Schema, model } = require('mongoose');

// One Didit identity-verification record per user. Replaces the old
// KYCDocument + Veriff flow: Didit's hosted session handles document
// capture, liveness and face match itself, so the extracted PII (name,
// date of birth, document number, ...) lives in `decision` exactly as
// Didit reported it. The document/selfie images Didit captures are only
// reachable through presigned URLs that expire quickly, so those alone are
// downloaded once (see persistDiditMedia in KYCController) and re-hosted
// here so admins can keep viewing them after Didit's URL goes stale.
const DiditVerificationSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    sessionId: { type: String },
    sessionToken: { type: String },
    workflowId: { type: String },
    status: {
      type: String,
      enum: [
        'Not Started',
        'In Progress',
        'Approved',
        'Declined',
        'In Review',
        'Awaiting User',
        'Resubmitted',
        'Expired',
        'Abandoned',
        'Kyc Expired'
      ],
      default: 'Not Started'
    },
    decision: { type: Schema.Types.Mixed },
    frontImageUrl: { type: String },
    backImageUrl: { type: String },
    selfieImageUrl: { type: String },
    lastEventId: { type: String },
    lastWebhookAt: { type: Date }
  },
  { timestamps: true }
);

module.exports = model('DiditVerification', DiditVerificationSchema);
