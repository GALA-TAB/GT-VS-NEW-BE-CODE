const { Schema, model } = require('mongoose');

// One Didit identity-verification record per user. Replaces the old
// KYCDocument + Veriff flow: Didit's hosted session handles document
// capture, liveness and face match itself, so there are no stored
// front/back/selfie images here — just the session reference and the
// latest status/decision reported by Didit's webhook.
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
    lastEventId: { type: String },
    lastWebhookAt: { type: Date }
  },
  { timestamps: true }
);

module.exports = model('DiditVerification', DiditVerificationSchema);
