const { Schema, model } = require('mongoose');
const crypto = require('crypto');

const generateBookingRef = () => {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const suffix = crypto.randomBytes(3).toString('hex').toUpperCase(); // 6 hex chars
  return `GT-${year}${month}-${suffix}`;
};

const BookingSchema = new Schema(
  {
    bookingRef: {
      type: String,
      unique: true,
      sparse: true,
      trim: true
    },
    user: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true // Index for faster lookup
    },
    service: {
      type: Schema.Types.ObjectId,
      ref: 'ServiceListing',
      required: true,
      index: true
    },
    checkIn: {
      type: Date,
      required: true
    },
    checkOut: {
      type: Date,
      required: true
    },
    guests: {
      type: Number,
    },
    totalPrice: {
      type: Number,
      required: true,
      min: [0, 'Total price must be positive']
    },
    // ── Tax breakdown (customer-facing only) ──────────────────────
    taxRate: {
      type: Number,
      default: 0   // percentage, e.g. 8.875
    },
    taxAmount: {
      type: Number,
      default: 0   // dollar amount of tax extracted from totalPrice
    },
    basePrice: {
      type: Number,
      default: 0   // totalPrice minus taxAmount
    },
    paymentStatus: {
      type: Boolean,
      default: false
    },
    paymentIntentId: {
      type: String,
      trim: true,
      default: null
    },
    referral: {
      attribution: { type: Schema.Types.ObjectId, ref: 'ReferralAttribution', default: null },
      referrer: { type: Schema.Types.ObjectId, ref: 'User', default: null },
      invitation: { type: Schema.Types.ObjectId, ref: 'ReferralInvitation', default: null },
      code: { type: String, trim: true, default: null },
      // eligible: this booking holds the referred customer's one reward.
      // zero_fee: the booking fee is 0%, so the booking does not qualify (and uses up nothing).
      // already_rewarded: the customer already produced a live reward.
      // terms_not_accepted: the referrer has not accepted the current program terms.
      // below_threshold: recorded under the earlier $500 minimum.
      eligibility: {
        type: String,
        enum: [
          'eligible',
          'below_threshold',
          'zero_fee',
          'already_rewarded',
          'terms_not_accepted',
          'self_referral',
          'not_new_customer',
          'invitation_unavailable',
          'vendor_not_participating'
        ],
        default: null
      },
      rulesModel: { type: String, default: null },
      rewardAmount: { type: Number, default: 0, min: 0 },
      rewardPercent: { type: Number, default: null },
      rewardCap: { type: Number, default: null },
      minimumPlatformFee: { type: Number, default: 0, min: 0 },
      completionDelayHours: { type: Number, default: 48, min: 0 },
      platformFeePercent: { type: Number, default: 0, min: 0 },
      platformFeeAmount: { type: Number, default: 0, min: 0 },
      retainedPlatformFee: { type: Number, default: 0, min: 0 },
      attributionRulesVersion: { type: Number, default: null },
      // Legacy percentage-program snapshot fields, kept for earlier bookings.
      serviceSubtotal: { type: Number, default: 0, min: 0 },
      ratePercent: { type: Number, default: 0, min: 0 },
      minimumServiceSubtotal: { type: Number, default: 0, min: 0 },
      commissionAmount: { type: Number, default: 0, min: 0 },
      vendorTermsVersion: { type: String, default: null },
      committedAt: { type: Date, default: null },
      completionConfirmedAt: { type: Date, default: null },
      auditTrail: [{
        action: { type: String, required: true },
        at: { type: Date, default: Date.now },
        metadata: { type: Schema.Types.Mixed, default: {} }
      }]
    },
    status: {
      type: String,
      enum: ['pending', 'booked', 'canceled', 'completed', 'rejected'],
      default: 'pending'
    },
    googleCalendarEventId: {
      type: String,
      default: null
    },
    isDeleted: {
      type: Boolean,
      default: false
    },
    bookingResponseTime: {
      type: Date,
      default: null
    },
    cancelRequest: {
      type: Boolean,
      default: false
    },
    cancelReason: {
      type: String,
      trim: true
    },
    // ── Escrow / Dispute Fields ────────────────────────────────────
    // Timestamp when the 72-hour dispute window closes (set when booking completes)
    escrowReleaseAt: {
      type: Date,
      default: null
    },
    // Whether an active dispute has been filed by the customer
    inDispute: {
      type: Boolean,
      default: false
    },
    disputeReason: {
      type: String,
      trim: true,
      default: null
    },
    disputeFiledAt: {
      type: Date,
      default: null
    },
    disputeResolvedAt: {
      type: Date,
      default: null
    },
    // 'refunded' | 'partial_refund' | 'released' – set when admin resolves
    disputeResolution: {
      type: String,
      enum: ['refunded', 'partial_refund', 'released', null],
      default: null
    },
    servicePrice: [
      {
        name: {
          type: String
        },
        price: {
          type: Number,
          required: true
        },
        description: {
          type: String,
          trim: true
        },
        pricingType: {
          type: String,
          enum: ['flat', 'quantity'],
          default: 'flat'
        },
        selectedQuantity: {
          type: Number,
          default: 1
        }
      }
    ],
    eventType: {
      type: String,
      trim: true,
      default: null
    },
    guestsOfHonor: [
      {
        type: String,
        trim: true
      }
    ],
    // Where the service is needed. Set for non-venue vendors (the venue's address when one is
    // booked with them, otherwise the address the customer entered).
    eventLocation: {
      address: { type: String, trim: true },
      city: { type: String, trim: true },
      state: { type: String, trim: true },
      postalCode: { type: String, trim: true },
      country: { type: String, trim: true },
      notes: { type: String, trim: true },
      latitude: Number,
      longitude: Number,
      source: { type: String, enum: ['venue', 'customer'] }
    }
  },
  { timestamps: true }
);

// Auto-generate bookingRef for new documents
BookingSchema.pre('validate', function (next) {
  if (this.isNew && !this.bookingRef) {
    this.bookingRef = generateBookingRef();
  }
  next();
});

// Index for sorting and filtering bookings efficiently
BookingSchema.index({
  user: 1,
  service: 1,
  status: 1,
  guests: 1,
  checkIn: 1,
  checkOut: 1,
  totalPrice: 1
});
BookingSchema.index({ createdAt: -1 }); // Index for sorting by creation date

module.exports = model('Booking', BookingSchema);
