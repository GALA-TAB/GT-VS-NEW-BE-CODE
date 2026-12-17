const Booking = require('../models/Bookings');
const Listing = require('../models/ServiceListing');
const Customer = require('../models/users/Customer');
const User = require('../models/users/User');
const AppError = require('../utils/appError');
const catchAsync = require('../utils/catchAsync');
const stripe = require('../config/stripe');
const { requestSchema } = require('../utils/joi/requestValidation');
const { createPaymentIntents } = require('../utils/stripe-utils/connect-accounts.util');
const extensionPayments = require('../utils/extensionPayments');
const { isStripePaymentMethodId, getSavedCard, forgetCard } = require('../utils/savedCard');
const { expireExtensionRequest } = require('../utils/extensionRequestExpiry');
const {
  createCustomer,
  attachPaymentMethod,
  updateCustomer,
  retrievePaymentMethod,
  capturePaymentIntent,
  verifyCoupon,
  cancelPaymentIntent,
  refundPaymentIntent
} = require('../utils/stripe-utils/customers.utils');
const joiError = require('../utils/joiError');
const PayHistory = require('../models/CustomerPayHistory');
const {
  getServiceBookingPrice,
  checkBookingDatesForExtension,
  checkBufferTimeAvailability
} = require('../utils/calculateServicePrice');
const Calendar = require('../models/Calendar');
const SharedCartPayment = require('../models/SharedCartPayment');
const sendNotification = require('../utils/storeNotification');
const { bookingformat } = require('../utils/dataformat');
const mongoose = require('mongoose');
const Email = require('../utils/email');
const Pricing = require('../models/Pricing');
const { maintoConnect } = require('../utils/stripe-utils/stripe-transfer.util');
const Payment = require('../models/Payment');
const Review = require('../models/Review');
const Extensionbooking = require('../models/Extensionbooking');
const Discount = require('../models/PromoDiscountCode');
const { normalizeIsDeleted, withSoftDeleteFilter } = require('../utils/softDeleteFilter');
const { moderateText } = require('../utils/mediaModeration');
const Wallet = require('../models/Wallet');
const BookingAgreement = require('../models/BookingAgreement');
const { sanitizeAgreementProof } = require('../utils/agreementProof');
const { sanitizeEventLocation, formatEventLocation } = require('../utils/eventLocation');
const ReferralAttribution = require('../models/ReferralAttribution');
const ReferralCommission = require('../models/ReferralCommission');
const { resolveReferralAttribution } = require('../utils/referralAttribution');
const { getCurrentSettings } = require('../utils/referralSettings');
const {
  buildReferralSnapshot,
  claimRewardForBooking,
  applyRefundToReferralReward
} = require('../utils/referralRewards');

// serviceTypeId may be a single id or several (comma separated or repeated query param).
const serviceTypeMatchStage = (serviceTypeId) => {
  const ids = []
    .concat(serviceTypeId)
    .flatMap((value) => String(value).split(','))
    .map((value) => value.trim())
    .filter(Boolean)
    .map((value) => new mongoose.Types.ObjectId(value));
  if (!ids.length) return null;
  return {
    $match: {
      'service.serviceTypeId': ids.length === 1 ? ids[0] : { $in: ids }
    }
  };
};

const filter = (param) => {
  const { status, startDate, endDate, cancelRequest } = param;
  const query = [];

  if (startDate && endDate) {
    const start = new Date(startDate);
    const end = new Date(endDate);
    query.push({
      $match: {
        $and: [{ checkIn: { $gte: start } }, { checkOut: { $lte: end } }]
      }
    });
  } else {
    if (startDate) {
      const start = new Date(startDate);
      query.push({
        $match: {
          checkIn: { $gte: start }
        }
      });
    }
    if (endDate) {
      const end = new Date(endDate);
      query.push({
        $match: {
          checkOut: { $lte: end }
        }
      });
    }
  }

  if (status) {
    query.push({ $match: { status } });
  }
  if (cancelRequest === 'true' || cancelRequest === true) {
    query.push({ $match: { cancelRequest: true } });
  }

  // Add filter for serviceTypeId
  console.log('Filter query:', query);

  return query;
};

const syncReferralCommissionAfterRefund = async (booking, customerRefundAmount, fullyRefunded, actorId) => {
  if (!booking.referral?.eligibility) return;
  await applyRefundToReferralReward({
    booking,
    refundAmount: customerRefundAmount,
    fullRefund: fullyRefunded,
    bookingCanceled: booking.status === 'canceled',
    actorId,
    source: fullyRefunded ? 'full_refund' : 'partial_refund'
  });
};

const createBooking = catchAsync(async (req, res, next) => {
  const {
    service,
    checkIn,
    checkOut,
    guests,
    paymentMethodid,
    saveCard,
    paymentSource,
    sharedCartPaymentToken,
    message,
    couponCode,
    addOnServices,
    timezone,
    eventType,
    guestsOfHonor,
    eventLocation,
    signatureImage,
    initialsImage,
    idFrontImage,
    idBackImage,
    agreementSnapshot,
    agreementProof,
    referralAttributionToken,
    referralCode,
    referralVisitorId,
  } = req.body;

  const isWalletPayment = paymentSource === 'wallet';
  // Sentinel set by the shared-cart-payment/QR flow — payment was already
  // collected via that link, so this request must not attempt to charge the
  // customer again. Verified against the backend record below, not trusted
  // as-is from the client.
  const isSharedCartPayment = paymentMethodid === 'shared_cart_payment';
  // Customers choose at checkout whether the card may be reused for later booking changes
  const shouldSaveCard = saveCard !== false && saveCard !== 'false';

  // ── Text content moderation on booking message ──
  if (message) {
    const { approved, reasons } = moderateText(message);
    if (!approved) {
      return next(new AppError(
        `Your message contains prohibited content: ${reasons[0]}`,
        400,
        { field: 'message', reasons }
      ));
    }
  }

  console.log('Request body:', req.body);
  const { error } = requestSchema.validate(req.body, {
    allowUnknown: true,
    abortEarly: false,
    convert: true
  });

  if (error) {
    const errorFields = joiError(error);
    return next(new AppError('Invalid request', 400, { errorFields }));
  }

  const listingExists = await Listing.findById(service).populate('vendorId', 'SleepMode _id firstName lastName fullName customPricingPercentage');
  if (!listingExists) {
    return next(new AppError('Listing Not Found', 404));
  }

  // Where the vendor's service is needed (non-venue bookings); shown to the vendor and the customer.
  const bookingEventLocation = sanitizeEventLocation(eventLocation);
  if (bookingEventLocation?.notes) {
    const { approved, reasons } = moderateText(bookingEventLocation.notes);
    if (!approved) {
      return next(new AppError(
        `Your location notes contain prohibited content: ${reasons[0]}`,
        400,
        { field: 'eventLocation.notes', reasons }
      ));
    }
  }
  const eventAddressText = formatEventLocation(bookingEventLocation);
  const eventAddressSuffix = eventAddressText ? ` Service address: ${eventAddressText}.` : '';
  const existingBooking = await Booking.findOne({
    service,
    status: { $in: ['pending', 'booked'] },
    $or: [
      {
        checkIn: { $lt: new Date(checkOut) },
        checkOut: { $gt: new Date(checkIn) }
      }
    ]
  });
  const checkCalendar = await Calendar.findOne({
    $or: [
      {
        serviceId: service,
        start: { $lt: new Date(checkOut) },
        end: { $gt: new Date(checkIn) }
      },
      {
        userId: listingExists?.vendorId?._id.toString(),
        start: { $lt: new Date(checkOut) },
        end: { $gt: new Date(checkIn) }
      }
    ]
  });

  console.log(listingExists, 'check calendar', checkCalendar);

  if (existingBooking) {
    return next(new AppError('This service is already booked for the selected dates.', 400));
  }
  if (checkCalendar) {
    return next(
      new AppError('This service is already booked or reserved for the selected dates.', 400)
    );
  }

  // Check buffer time availability (vendor-side check - doesn't affect pricing)
  const bufferCheck = await checkBufferTimeAvailability(
    new Date(checkIn),
    new Date(checkOut),
    service,
    listingExists.bufferTime || 0,
    listingExists.bufferTimeUnit || 'minutes',
    listingExists.durationUnit || 'hours',
    listingExists.minimumDuration || 0,
    timezone
  );

  if (!bufferCheck.available) {
    return next(new AppError(bufferCheck.reason, 400));
  }

  if (listingExists?.vendorId?.SleepMode === true) {
    return next(
      new AppError('This listing is currently unavailable because it is in sleep mode', 400)
    );
  }

  if (guests > listingExists?.maxGuests) {
    return next(
      new AppError(`Invalid request`, 400, {
        guests: `Max Guests for this service is ${listingExists?.maxGuests}`
      })
    );
  }

  const userId = req.user._id;
  const user = await Customer.findById(userId);

  if (!user) {
    return next(new AppError('User not found', 404));
  }

  // Never trust the client's claim that a shared-cart-payment link covers
  // this booking — verify it belongs to this user, is fully paid, and that
  // this exact service+dates was actually part of the paid cart (so a paid
  // link can't be replayed into a booking outside its original cart).
  let sharedCart = null;
  if (isSharedCartPayment) {
    if (!sharedCartPaymentToken) {
      return next(new AppError('Missing shared payment link token', 400));
    }
    sharedCart = await SharedCartPayment.findOne({
      token: sharedCartPaymentToken,
      createdBy: userId,
    });
    if (!sharedCart) {
      return next(new AppError('Payment link not found or not authorized', 404));
    }
    const remaining = sharedCart.totalAmount - sharedCart.amountPaid;
    if (sharedCart.paymentStatus !== 'paid' || remaining > 0.01) {
      return next(new AppError('This payment link has not been fully paid yet', 402));
    }
    const matchesThisItem = sharedCart.cartItems.some(
      (item) =>
        String(item.serviceId) === String(service) &&
        new Date(item.checkIn).getTime() === new Date(checkIn).getTime() &&
        new Date(item.checkOut).getTime() === new Date(checkOut).getTime()
    );
    if (!matchesThisItem) {
      return next(new AppError('This service/date is not part of the paid cart link', 400));
    }
  }

  // Get or create a Stripe customer
  let { stripeCustomerId } = user;
  if (!isWalletPayment && !isSharedCartPayment) {
    // Verify existing Stripe customer is still valid, or create a new one
    if (stripeCustomerId) {
      try {
        const existing = await require('../utils/stripe-utils/customers.utils').getCustomer({ customerId: stripeCustomerId });
        if (existing.deleted) {
          stripeCustomerId = null; // Customer was deleted in Stripe, recreate
        }
      } catch (err) {
        console.error('Existing Stripe customer invalid, will recreate:', err.message);
        stripeCustomerId = null;
      }
    }

    if (!stripeCustomerId) {
      const customer = await createCustomer({
        email: user.email,
        name: `${user.firstName || ''} ${user.lastName || ''}`.trim()
      });

      stripeCustomerId = customer.id;

      // Save stripeCustomerId to the database
      await Customer.findByIdAndUpdate(userId, {
        $set: {
          stripeCustomerId,
          ...(shouldSaveCard && isStripePaymentMethodId(paymentMethodid) ? { paymentMethodid } : {})
        }
      });
    }
  }
  const { pricingModel, serviceDays, instantBookingCheck } = listingExists;
  let totalPriceforConfirm = getServiceBookingPrice(
    pricingModel,
    checkIn,
    checkOut,
    serviceDays,
    addOnServices,
    (serviceInfo = {
      timezone
    })
  );

  console.log('totalPriceforConfirm', totalPriceforConfirm);
  if (!isWalletPayment && !isSharedCartPayment) {
    await attachPaymentMethod({
      paymentMethodId: paymentMethodid,
      customerId: stripeCustomerId
    });
    // Make it the customer's default card, unless they chose not to save it
    if (shouldSaveCard) {
      await updateCustomer({
        stripeCustomerId,
        paymentMethodid
      });
    }
  }

  // Declared outside the coupon block: the booking agreement below records it
  // too. It used to be block-scoped, so saving the agreement threw a
  // ReferenceError for every booking and no agreement was ever stored.
  let discountValue = 0;
  if (couponCode) {
    const discount = await Discount.findOne({
      discountCode: couponCode,
      status: 'Active',
      isDeleted: false,
      vendorId: listingExists?.vendorId?._id
    });

    if (!discount) {
      return next(new AppError('Invalid  discount code', 404));
    }

    if (discount.discountType === 'Percentage' && totalPriceforConfirm) {
      discountValue = (totalPriceforConfirm * discount.percentage) / 100;
    } else if (discount.discountType === 'Fixed') {
      discountValue = discount.maxDiscount;
    }

    const coupon = await verifyCoupon({ couponCode });
    console.log(coupon, 'coupon verified in stripe');
    totalPriceforConfirm -= discountValue;
  }

  // ── Tax calculation (tax added on top of service price) ──
  const TAX_RATE = parseFloat(process.env.TAX_RATE || '8.875');
  const basePrice = totalPriceforConfirm;
  const taxAmount = parseFloat((basePrice * TAX_RATE / 100).toFixed(2));
  const totalWithTax = parseFloat((basePrice + taxAmount).toFixed(2));

  const serverAttribution = req.referralAttributionId
    ? await ReferralAttribution.findOne({ _id: req.referralAttributionId, status: 'active', expiresAt: { $gt: new Date() } })
    : (await resolveReferralAttribution({
      token: referralAttributionToken,
      code: referralCode,
      userId,
      visitorId: referralVisitorId
    }))?.attribution;
  const referralAttribution = serverAttribution || null;

  let paymentIntent = null;
  let finalTotalPrice = totalWithTax;

  if (isWalletPayment) {
    // ── Wallet payment path ──
    const wallet = await Wallet.findOne({ user: userId });
    if (!wallet || wallet.balance < totalWithTax) {
      return next(new AppError('Insufficient wallet balance', 400));
    }
    wallet.balance -= totalWithTax;
    wallet.transactions.push({
      type: 'payment',
      amount: -totalWithTax,
      description: `Booking payment for ${listingExists.title || 'service'}`,
    });
    await wallet.save();
  } else if (isSharedCartPayment) {
    // ── Shared-cart-payment (QR/link) path ── payment was already collected
    // and verified above; don't charge the customer again here.
    finalTotalPrice = totalWithTax;
  } else {
    // ── Card payment path (existing Stripe flow) ──
    const paymentAmount = Math.round(totalWithTax * 100);
    const currency = 'usd';
    const paymentMethodId = paymentMethodid;
    const customerId = stripeCustomerId;
    paymentIntent = await createPaymentIntents({
      amount: paymentAmount,
      currency,
      paymentMethodId,
      customerId,
      instantBookingCheck
    });
    finalTotalPrice = paymentIntent.amount / 100;
  }

  let referralSnapshot = null;
  if (referralAttribution) {
    try {
      const currentPricing = await Pricing.findOne().sort({ createdAt: -1 });
      const platformFeePercent = Number(
        listingExists.vendorId.customPricingPercentage || currentPricing?.pricingPercentage || 0
      );
      referralSnapshot = await buildReferralSnapshot({
        attribution: referralAttribution,
        user,
        vendorId: listingExists.vendorId?._id,
        finalTotalPrice,
        taxAmount,
        platformFeePercent,
        settings: await getCurrentSettings()
      });
    } catch (referralError) {
      // The customer has already paid; a referral problem must never block the booking.
      console.error('[referral] Could not evaluate booking for a referral reward:', referralError.message);
    }
  }

  const booking = await Booking.create({
    user: userId,
    service,
    checkIn,
    checkOut,
    guests,
    totalPrice: finalTotalPrice,
    taxRate: TAX_RATE,
    taxAmount,
    basePrice,
    message,
    paymentIntentId: paymentIntent?.id || null,
    servicePrice: addOnServices,
    eventType: eventType || null,
    guestsOfHonor: guestsOfHonor || [],
    eventLocation: bookingEventLocation || undefined,
    referral: referralSnapshot
  });
  res.locals.dataId = booking._id; // Store the ID of the created booking in res.locals

  if (referralSnapshot?.eligibility === 'eligible') {
    try {
      await claimRewardForBooking({
        booking,
        vendorId: listingExists.vendorId._id,
        paymentIntentIds: paymentIntent?.id
          ? [paymentIntent.id]
          : (sharedCart?.payments || []).map((payment) => payment.paymentIntentId).filter(Boolean)
      });
    } catch (referralError) {
      console.error('[referral] Failed to record booking reward:', referralError.message);
    }
  }

  // Once every cart item for this shared-payment link has produced a
  // booking, mark it consumed so the link can't be replayed further.
  if (isSharedCartPayment && sharedCart) {
    sharedCart.bookingIds.push(booking._id);
    if (sharedCart.bookingIds.length >= sharedCart.cartItems.length) {
      sharedCart.consumed = true;
    }
    await sharedCart.save();
  }

  // Save agreement with signature if provided
  if (signatureImage && initialsImage) {
    try {
      // For a booking paid through a shared link, the proof recorded when the
      // customer signed (what they ticked, plus when/where) is authoritative:
      // the page that finishes the booking may have been reloaded and no
      // longer remembers the acknowledgements.
      const storedProof =
        isSharedCartPayment && sharedCart?.agreementProof?.acknowledgements
          ? sharedCart.agreementProof
          : null;
      const proof = sanitizeAgreementProof(storedProof || agreementProof);
      // req.signingMeta is only ever set server-side (shared-cart auto-booking),
      // never from the request body, so it can't be spoofed by a client.
      const signingMeta = req.signingMeta || storedProof?.signingMeta || {};
      await BookingAgreement.create({
        booking: booking._id,
        user: userId,
        service,
        vendor: listingExists?.vendorId?._id,
        signatureImage,
        initialsImage,
        idFrontImage: idFrontImage || '',
        idBackImage: idBackImage || '',
        agreementSnapshot: agreementSnapshot || {
          serviceName: listingExists?.title,
          vendorName: `${listingExists?.vendorId?.firstName || ''} ${listingExists?.vendorId?.lastName || ''}`.trim(),
          checkIn,
          checkOut,
          guests,
          totalPrice: finalTotalPrice,
          addOnServices,
          discountValue: discountValue || 0,
          cancellationPolicy: listingExists?.cancellationPolicy || '',
          vendorRules: listingExists?.rules || '',
          paymentMethod: isWalletPayment ? 'wallet' : (isSharedCartPayment ? 'shared_cart_payment' : 'card'),
        },
        ...(proof?.termsVersion && { termsVersion: proof.termsVersion }),
        ...(proof?.termsSnapshot?.length && { termsSnapshot: proof.termsSnapshot }),
        ...(proof?.acknowledgements && { acknowledgements: proof.acknowledgements }),
        ...(signingMeta.signedAt && { signedAt: signingMeta.signedAt }),
        ipAddress:
          signingMeta.ipAddress || req.ip || req.headers['x-forwarded-for'] || req.connection?.remoteAddress,
        userAgent: signingMeta.userAgent || req.headers['user-agent'],
      });
    } catch (agreementError) {
      console.error(`Failed to save booking agreement for booking ${booking._id}:`, agreementError.message);
      // Don't block the booking — agreement save failure is non-critical
    }
  }

  console.log(paymentIntent, 'paymentIntent created successfully');
  if (isWalletPayment || isSharedCartPayment || (instantBookingCheck === true && paymentIntent?.status === 'succeeded')) {
    const paymentHistory = await PayHistory.create({
      payoutId: isWalletPayment ? `wallet_${booking._id}` : (isSharedCartPayment ? `shared_cart_${booking._id}` : paymentIntent?.id),
      customerId: booking?.user,
      bookingId: booking._id,
      bank: isWalletPayment ? 'Wallet' : (isSharedCartPayment ? 'Shared Payment Link' : (paymentIntent?.cardDetails?.brand || 'N/A')),
      totalAmount: isWalletPayment || isSharedCartPayment ? Math.round(finalTotalPrice) : Math.round(paymentIntent?.amount / 100),

      status: 'Paid'
    });
    if (booking.referral?.eligibility === 'eligible' && paymentHistory) {
      await ReferralCommission.updateOne(
        { booking: booking._id },
        { $addToSet: { paymentHistoryTransactions: paymentHistory._id } }
      );
    }
    booking.status = 'booked';
    if (booking.referral?.eligibility === 'eligible') booking.paymentStatus = true;
    await booking.save();
    sendNotification({
      userId: listingExists?.vendorId?._id,
      title: instantBookingCheck ? 'Booking Confirmed' : 'New Booking Request',
      message: instantBookingCheck
        ? `A booking from ${user?.firstName} ${user?.lastName} has been confirmed.${eventAddressSuffix}`
        : `You have a new booking request from ${user?.firstName} ${user?.lastName}.${eventAddressSuffix}`,
      type: 'booking',
      fortype: 'new_venue',
      permission: 'bookings',
      linkUrl: instantBookingCheck
        ? `/vendor-dashboard/confirm-booking-details/${booking._id}`
        : `/vendor-dashboard/booking-details/${booking._id}`
    });

    // Send service address reveal notification to customer for instant bookings
    if (instantBookingCheck) {
      let instantAddressText = '';
      if (listingExists?.serviceAddress) {
        const parts = [
          listingExists.serviceAddress.street,
          listingExists.serviceAddress.city,
          listingExists.serviceAddress.state,
          listingExists.serviceAddress.postalCode,
          listingExists.serviceAddress.country
        ].filter(Boolean);
        instantAddressText = parts.join(', ');
      } else if (listingExists?.location?.address) {
        const parts = [
          listingExists.location.address,
          listingExists.location.city,
          listingExists.location.state,
          listingExists.location.postalCode,
          listingExists.location.country
        ].filter(Boolean);
        instantAddressText = parts.join(', ');
      }

      let instantLocationLink = '';
      if (listingExists?.location?.latitude && listingExists?.location?.longitude) {
        instantLocationLink = `https://www.google.com/maps?q=${listingExists.location.latitude},${listingExists.location.longitude}`;
      }

      sendNotification({
        userId: userId,
        title: 'Booking Confirmed',
        message: `Your booking has been confirmed. Below is the venue address for your event.\n\nService Address: ${instantAddressText || 'Contact vendor for address'}${instantLocationLink ? `\n\nView on Map: ${instantLocationLink}` : ''}`,
        type: 'booking',
        fortype: 'booking',
        permission: 'bookings',
        linkUrl: `/user-dashboard/user-booking-details/${booking._id}`
      });

      // Send booking confirmation email with service address to customer (instant booking)
      try {
        if (user?.email) {
          await new Email(user.email, user.firstName).send(
            'bookingConfirmed',
            'Your Booking is Confirmed - Venue Address Inside',
            {
              customerName: user.firstName || 'Guest',
              serviceTitle: listingExists.title,
              checkIn: new Date(checkIn).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }),
              checkOut: new Date(checkOut).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }),
              guests: guests,
              totalPrice: booking.totalPrice,
              serviceAddress: instantAddressText || null,
              mapLink: instantLocationLink || null
            }
          );
        }
      } catch (emailErr) {
        console.error('Failed to send instant booking confirmation email:', emailErr.message);
      }
    }
  } else {
    sendNotification({
      userId: listingExists?.vendorId?._id,
      title: 'New Booking Request',
      message: `You have a new booking request from ${user?.firstName} ${user?.lastName}.${eventAddressSuffix}`,
      type: 'booking',
      fortype: 'new_venue',
      permission: 'bookings',
      linkUrl: `/vendor-dashboard/booking-details/${booking._id}`
    });
  }
  // Wallet and shared-cart bookings send placeholder text, never a card to remember
  if (shouldSaveCard && isStripePaymentMethodId(paymentMethodid)) {
    user.paymentMethodid = paymentMethodid;
    await user.save();
  }
  return res.status(200).json({
    status: 'success',
    message: 'Booking created successfully',
    booking
  });
});

const updateBookingRequestStatus = catchAsync(async (req, res, next) => {
  const { bookingId } = req.params;
  const { status = 'booked' } = req.body;
  // Check if booking exists
  const booking = await Booking.findById(bookingId);
  if (!booking) {
    return next(new AppError('Booking not found', 404));
  }
  const listing = await Listing.findById(booking.service);
  if (
    (!listing || listing?.vendorId.toString() !== req.user._id.toString()) &&
    req.user.role !== 'admin'
  ) {
    return next(new AppError('Unauthorized to update this booking', 403));
  }
  const findcustomer = await Customer.findById(booking?.user);
  if (!findcustomer) {
    return next(new AppError('Cutomer of this booking request  not found', 404));
  }

  if (status === 'booked') {
    const paymentIntent = await retrievePaymentMethod({
      paymentMethodId: booking?.paymentIntentId
    });
    if (paymentIntent.status === 'requires_capture') {
      const capturedPayment = await capturePaymentIntent({
        paymentIntentId: booking?.paymentIntentId
      });
      console.log('capturedPayment', capturedPayment);
      if (capturedPayment.status !== 'succeeded') {
        return next(new AppError('Payment capture failed', 400));
      }
      const paymentHistory = await PayHistory.create({
        payoutId: capturedPayment?.id,
        customerId: booking?.user,
        bookingId: booking._id,
        bank: capturedPayment?.payment_method?.card?.brand,
        totalAmount: Math.round(capturedPayment?.amount / 100),
        status: 'Paid'
      });
      await ReferralCommission.updateOne(
        { booking: booking._id },
        { $addToSet: { paymentIntentIds: capturedPayment.id, paymentHistoryTransactions: paymentHistory._id } }
      );
    }
    if (booking.referral?.eligibility === 'eligible' && paymentIntent.status === 'succeeded') {
      booking.paymentStatus = true;
    }

    // Construct Google Maps link for service location
    let locationLink = '';
    let serviceAddressText = '';
    if (listing?.location) {
      if (listing.location.latitude && listing.location.longitude) {
        // Use coordinates for precise location
        locationLink = `https://www.google.com/maps?q=${listing.location.latitude},${listing.location.longitude}`;
      } else if (listing.location.address) {
        // Fallback to address if coordinates not available
        const addressParts = [
          listing.location.address,
          listing.location.city,
          listing.location.state,
          listing.location.country,
          listing.location.postalCode
        ]
          .filter(Boolean)
          .join(', ');
        locationLink = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(addressParts)}`;
      }
    }

    // Build readable service address for the customer
    if (listing?.serviceAddress) {
      const parts = [
        listing.serviceAddress.street,
        listing.serviceAddress.city,
        listing.serviceAddress.state,
        listing.serviceAddress.postalCode,
        listing.serviceAddress.country
      ].filter(Boolean);
      serviceAddressText = parts.join(', ');
    } else if (listing?.location?.address) {
      const parts = [
        listing.location.address,
        listing.location.city,
        listing.location.state,
        listing.location.postalCode,
        listing.location.country
      ].filter(Boolean);
      serviceAddressText = parts.join(', ');
    }

    sendNotification({
      userId: booking?.user,
      title: 'Booking Confirmed',
      message: `Your booking has been confirmed. Below is the venue address for your event.\n\nService Address: ${serviceAddressText || 'Contact vendor for address'}${locationLink ? `\n\nView on Map: ${locationLink}` : ''}`,
      type: 'booking',
      fortype: 'booking',
      permission: 'bookings',
      linkUrl: `/user-dashboard/user-booking-details/${booking._id}`
    });

    // Send booking confirmation email with service address to customer
    try {
      if (findcustomer?.email) {
        await new Email(findcustomer.email, findcustomer.firstName).send(
          'bookingConfirmed',
          'Your Booking is Confirmed - Venue Address Inside',
          {
            customerName: findcustomer.firstName || 'Guest',
            serviceTitle: listing.title,
            checkIn: new Date(booking.checkIn).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }),
            checkOut: new Date(booking.checkOut).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }),
            guests: booking.guests,
            totalPrice: booking.totalPrice,
            serviceAddress: serviceAddressText || null,
            mapLink: locationLink || null
          }
        );
      }
    } catch (emailErr) {
      console.error('Failed to send booking confirmation email:', emailErr.message);
    }

    booking.status = 'booked';
  } else if (status === 'rejected') {
    const cancelPaymentIntentd = await cancelPaymentIntent({
      paymentIntentId: booking?.paymentIntentId
    });
    console.log('cancelPaymentIntent', cancelPaymentIntentd);
    await PayHistory.create({
      payoutId: cancelPaymentIntentd?.id,
      customerId: booking?.user,
      bookingId: booking._id,
      bank: cancelPaymentIntentd?.cardDetails?.brand || 'N/A',
      totalAmount: Math.round(cancelPaymentIntentd?.amount / 100),
      status: 'Refunded',
      refundType: 'Full'
    });
    booking.status = 'rejected';
    sendNotification({
      userId: booking?.user,
      title: 'Booking Rejected',
      message: `Your booking request has been rejected by ${req.user?.firstName} ${req.user?.lastName}`,
      type: 'booking',
      fortype: 'booking',
      permission: 'bookings',
      linkUrl: `/user-dashboard/user-booking-details/${booking._id}`
    });
  } else {
    return next(new AppError(`Invalid status ${status}`, 400));
  }

  if (!booking.bookingResponseTime) {
    booking.bookingResponseTime = Date.now();
  }
  await booking.save();
  res.locals.dataId = booking._id; // Store the ID of the updated booking in res.locals
  return res.status(200).json({
    status: 'success',
    message: `Booking request ${status} successfully`,
    booking
  });
});

const cancelBooking = catchAsync(async (req, res, next) => {
  const { id } = req.params;

  const booking = await Booking.findOne({ _id: id }).populate('service');

  if (!booking) {
    return next(new AppError('Booking not found', 404));
  }

  if (
    (req.user.role === 'customer' && booking.user.toString() !== req.user._id.toString()) ||
    (req.user.role === 'vendor' && booking.service.vendorId.toString() !== req.user._id.toString())
  ) {
    return next(new AppError('Unauthorized to cancel this booking', 403));
  }

  if (['canceled', 'rejected', 'completed'].includes(booking.status)) {
    return next(
      new AppError('Invalid request', 400, { status: `Booking already ${booking.status}` })
    );
  }
  // Compare checkIn date in UTC with current UTC date
  if (booking.status === 'booked') {
    booking.cancelRequest = true;
    await booking.save();
    return res.status(200).json({
      status: 'success',
      message: 'Booking cancellation request submitted successfully'
    });
  }

  if (booking.status === 'pending') {
    const paymentIntent = await cancelPaymentIntent({
      paymentIntentId: booking.paymentIntentId
    });
    console.log('cancelPaymentIntent', paymentIntent);
    await PayHistory.create({
      payoutId: paymentIntent?.id,
      customerId: booking?.user,
      bookingId: booking._id,
      bank: paymentIntent?.cardDetails?.brand || 'N/A',
      totalAmount: Math.round(paymentIntent?.amount / 100),
      status: 'Refunded',
      refundType: 'Full'
    });
  } else if (booking.status === 'booked') {
    // Check if the paymentIntent exists and is not already canceled
    const refundedPayment = await refundPaymentIntent({
      paymentIntentId: booking.paymentIntentId,
      amount: booking.amount
    });
    await PayHistory.findOneAndUpdate(
      { bookingId: booking._id },
      {
        status: 'Refunded',
        refundType: 'Full',
        totalAmount: Math.round(refundedPayment?.amount / 100)
      },
      { new: true, upsert: true }
    );
    if (!refundedPayment || refundedPayment.status !== 'succeeded') {
      return next(
        new AppError('Invalid request', 400, {
          status: 'Refund failed or payment intent not found'
        })
      );
    }
  }

  const data = await Booking.findOneAndUpdate(
    { _id: id },
    { status: 'canceled', cancelReason: req.body.cancelReason }
  ).populate('service');
  if (data?.referral?.eligibility) {
    await syncReferralCommissionAfterRefund(data, data.totalPrice, true, req.user._id);
  }
  sendNotification({
    userId: booking?.service?.vendorId,
    title: 'Booking Canceled',
    message: `Booking has been canceled by the ${req.user.firstName} ${req.user.lastName}`,
    type: 'booking',
    fortype: 'venue_cancellation',
    permission: 'bookings',
    linkUrl: `/vendor-dashboard/cancelled-booking-details/${data._id}`
  });

  sendNotification({
    userId: booking?.user,
    title: 'Booking Canceled',
    message: `Your booking has been canceled successfully by ${req.user.firstName} ${req.user.lastName}. `,
    type: 'booking',
    fortype: 'venue_cancellation',
    permission: 'bookings',
    linkUrl: `/user-dashboard/user-booking-details/${data._id}`
  });

  res.locals.dataId = id; // Store the ID of the canceled booking in res.locals
  return res.status(200).json({
    status: 'success',
    message: 'Booking canceled and deleted successfully'
  });
});
// Get all bookings (admin or dashboard)
const getAllBookings = catchAsync(async (req, res, next) => {
  const page = parseInt(req.query.page) || 1;
  const limit = parseInt(req.query.limit) || 10;
  const filerQuery = filter(req.query);
  const searchQuery = req.query.search
    ? {
        $or: [
          { 'service.title': { $regex: req.query.search, $options: 'i' } },
          { 'user.fullName': { $regex: req.query.search, $options: 'i' } }
        ]
      }
    : {};

  const query = [
    ...filerQuery,
    ...bookingformat,
    {
      $match: {
        ...searchQuery
      }
    }
  ];
  if (req.query.serviceTypeId) {
    const serviceTypeStage = serviceTypeMatchStage(req.query.serviceTypeId);
    if (serviceTypeStage) query.push(serviceTypeStage);
  }

  const [total, bookings] = await Promise.all([
    Booking.aggregate([...query, { $count: 'total' }]),
    Booking.aggregate([
      ...query,
      { $sort: { createdAt: -1 } },
      { $skip: (page - 1) * limit },
      { $limit: limit }
    ])
  ]);

  return res.status(200).json({
    status: 'success',
    message: 'Bookings fetched successfully',
    total: total[0]?.total || 0,
    page,
    totalPages: Math.ceil(total[0]?.total / limit),
    bookings
  });
});

// Average of the reviews other users (vendors) left on a customer's bookings
const customerRatingStages = [
  {
    $lookup: {
      from: 'bookings',
      localField: 'user._id',
      foreignField: 'user',
      pipeline: [{ $project: { _id: 1 } }],
      as: 'customerBookings'
    }
  },
  {
    $lookup: {
      from: 'reviews',
      let: { bookingIds: '$customerBookings._id', customerId: '$user._id' },
      pipeline: [
        {
          $match: {
            $expr: {
              $and: [
                { $in: ['$reviewOn', '$$bookingIds'] },
                { $ne: ['$reviewer', '$$customerId'] },
                { $eq: ['$isDeleted', false] }
              ]
            }
          }
        },
        { $group: { _id: null, average: { $avg: '$rating' }, count: { $sum: 1 } } }
      ],
      as: 'customerReviewStats'
    }
  },
  {
    $addFields: {
      'user.averageRating': {
        $round: [{ $ifNull: [{ $first: '$customerReviewStats.average' }, 0] }, 1]
      },
      'user.reviewCount': { $ifNull: [{ $first: '$customerReviewStats.count' }, 0] }
    }
  },
  { $project: { customerBookings: 0, customerReviewStats: 0 } }
];

// Get all bookings for vendor listing services
const getAllBookingsForVendorService = catchAsync(async (req, res, next) => {
  const page = parseInt(req.query.page) || 1;
  const limit = parseInt(req.query.limit) || 10;
  console.log(req.query, 'this is query for get the request of cancel');
  const filerQuery = filter(req.query);
  const searchQuery = req.query.search
    ? {
        $or: [
          { 'service.title': { $regex: req.query.search, $options: 'i' } },
          { 'user.fullName': { $regex: req.query.search, $options: 'i' } }
        ]
      }
    : {};

  const query = [
    ...filerQuery,
    ...bookingformat,
    {
      $match: {
        'service.vendorId': new mongoose.Types.ObjectId(req.user?._id),
        ...searchQuery
      }
    }
  ];
  if (req.query.serviceTypeId) {
    const serviceTypeStage = serviceTypeMatchStage(req.query.serviceTypeId);
    if (serviceTypeStage) query.push(serviceTypeStage);
  }

  const [total, bookings] = await Promise.all([
    Booking.aggregate([...query, { $count: 'total' }]),
    Booking.aggregate([
      ...query,
      { $sort: { createdAt: -1 } },
      { $skip: (page - 1) * limit },
      { $limit: limit },
      ...customerRatingStages
    ])
  ]);

  console.log(total, 'total booking');

  return res.status(200).json({
    status: 'success',
    message: 'Bookings fetched successfully',
    total: total[0]?.total || 0,
    page,
    totalPages: Math.ceil(total[0]?.total / limit),
    bookings
  });
});

const getAllBookingsForCustomer = catchAsync(async (req, res, next) => {
  const isDeleted = normalizeIsDeleted(req.query.isDeleted);
  const page = parseInt(req.query.page) || 1;
  const limit = parseInt(req.query.limit) || 10;
  const filerQuery = filter(req.query);
  const searchQuery = req.query.search
    ? {
        $or: [
          { 'service.title': { $regex: req.query.search, $options: 'i' } },
          { 'service.description': { $regex: req.query.search, $options: 'i' } },
          { 'vendor.fullName': { $regex: req.query.search, $options: 'i' } }
        ]
      }
    : {};
  const query = [
    { $match: withSoftDeleteFilter({ user: req.user?._id }, isDeleted) },
    ...filerQuery,
    ...bookingformat,
    {
      $match: {
        ...searchQuery
      }
    }
  ];
  if (req.query.serviceTypeId) {
    const serviceTypeStage = serviceTypeMatchStage(req.query.serviceTypeId);
    if (serviceTypeStage) query.push(serviceTypeStage);
  }

  // Get total count for pagination
  const total = await Booking.aggregate([...query, { $count: 'total' }]);

  // Fetch bookings with pagination and population
  const bookings = await Booking.aggregate([
    ...query,
    { $sort: { createdAt: -1 } },
    { $skip: (page - 1) * limit },
    { $limit: limit }
  ]);

  return res.status(200).json({
    total: total[0]?.total || 0,
    page,
    totalPages: Math.ceil(total[0]?.total / limit),
    bookings
  });
});

// Get booking by ID
const getBookingById = catchAsync(async (req, res, next) => {
  const booking = await Booking.findOne({ _id: req.params.id, isDeleted: false })
    .populate('user')
    .populate({
      path: 'service',
      populate: [
        { path: 'serviceTypeId' },
        { path: 'filters.filterId' },
        { path: 'vendorId', select: 'profilePicture email lastName firstName' },
        { path: 'faqs' },
        { path: 'eventTypes' }
      ]
    });
  // .populate('payment');

  if (!booking) {
    return next(new AppError('Booking not found', 404));
  }

  const payment = await Payment.findOne({ booking: booking._id })
    .select('amount systemFee referralCommission escrowStatus stripeTransferId');

  // The customer's review of this booking, so the frontend can offer
  // "Edit review" instead of a duplicate "Leave a review" (same shape as bookingformat)
  const reviewByUser = booking.user
    ? await Review.findOne({
        reviewOn: booking._id,
        reviewer: booking.user._id,
        isDeleted: false
      })
    : null;

  return res.status(200).json({
    status: 'success',
    data: { ...booking.toObject(), payment, reviewByUser }
  });
});

// Get bookings that have messages for a given user (vendor or customer)
const getBookingsWithMessagesByUser = catchAsync(async (req, res, next) => {
  const targetUserId = req.params.userId || req.user._id;
  const page = parseInt(req.query.page, 10) || 1;
  const limit = parseInt(req.query.limit, 10) || 10;
  const skip = (page - 1) * limit;
  const search = req.query.search ? String(req.query.search).trim() : null;

  // Authorization: if requesting another user's data, only admin can do that
  if (
    req.params.userId &&
    req.user.role !== 'admin' &&
    req.params.userId !== req.user._id.toString()
  ) {
    return next(new AppError('Unauthorized to fetch other user data', 403));
  }

  // Ensure target user exists and determine their role
  const targetUser = await User.findById(targetUserId).select('role firstName lastName');
  if (!targetUser) return next(new AppError('Target user not found', 404));

  const isVendor = targetUser.role === 'vendor';

  // Build base aggregation on bookings
  const basePipeline = [];

  // Lookup service to get vendor and service title
  basePipeline.push(
    {
      $lookup: {
        from: 'servicelistings',
        localField: 'service',
        foreignField: '_id',
        as: 'service'
      }
    },
    { $unwind: { path: '$service', preserveNullAndEmptyArrays: true } }
  );

  // Role based matching: vendor -> service.vendorId, customer -> booking.user
  if (isVendor) {
    basePipeline.push({
      $match: { 'service.vendorId': new mongoose.Types.ObjectId(targetUserId) }
    });
  } else {
    basePipeline.push({ $match: { user: new mongoose.Types.ObjectId(targetUserId) } });
  }

  // Lookup last message (with sender info) and message count
  basePipeline.push(
    {
      $lookup: {
        from: 'messages',
        let: { bookingId: '$_id' },
        pipeline: [
          { $match: { $expr: { $eq: ['$bookingId', '$$bookingId'] } } },
          { $sort: { createdAt: -1 } },
          { $limit: 1 },
          {
            $lookup: {
              from: 'users',
              localField: 'sender',
              foreignField: '_id',
              as: 'senderInfo'
            }
          },
          { $unwind: { path: '$senderInfo', preserveNullAndEmptyArrays: true } },
          {
            $project: {
              _id: 1,
              content: 1,
              createdAt: 1,
              sender: {
                _id: '$senderInfo._id',
                firstName: '$senderInfo.firstName',
                lastName: '$senderInfo.lastName',
                profilePicture: '$senderInfo.profilePicture',
                role: '$senderInfo.role'
              }
            }
          }
        ],
        as: 'lastMessage'
      }
    },
    {
      $lookup: {
        from: 'messages',
        let: { bookingId: '$_id' },
        pipeline: [
          { $match: { $expr: { $eq: ['$bookingId', '$$bookingId'] } } },
          { $count: 'count' }
        ],
        as: 'messageCount'
      }
    },
    {
      $addFields: {
        messageCount: { $ifNull: [{ $arrayElemAt: ['$messageCount.count', 0] }, 0] },
        lastMessage: { $arrayElemAt: ['$lastMessage', 0] }
      }
    },
    { $match: { messageCount: { $gt: 0 } } }
  );

  // Lookup client and vendor user info (for search/display)
  basePipeline.push(
    {
      $lookup: {
        from: 'users',
        localField: 'user',
        foreignField: '_id',
        as: 'client'
      }
    },
    { $unwind: { path: '$client', preserveNullAndEmptyArrays: true } },
    {
      $lookup: {
        from: 'users',
        localField: 'service.vendorId',
        foreignField: '_id',
        as: 'vendor'
      }
    },
    { $unwind: { path: '$vendor', preserveNullAndEmptyArrays: true } }
  );

  // Apply search (if provided) against service title, client and vendor names
  if (search) {
    const regex = new RegExp(search, 'i');
    basePipeline.push({
      $match: {
        $or: [
          { 'service.title': { $regex: regex } },
          { 'client.firstName': { $regex: regex } },
          { 'client.lastName': { $regex: regex } },
          { 'vendor.firstName': { $regex: regex } },
          { 'vendor.lastName': { $regex: regex } }
        ]
      }
    });
  }

  // Final projection
  const projectStage = {
    $project: {
      _id: 1,
      status: 1,
      checkIn: 1,
      checkOut: 1,
      createdAt: 1,
      totalPrice: 1,
      service: { _id: '$service._id', title: '$service.title' },
      client: {
        _id: '$client._id',
        firstName: '$client.firstName',
        lastName: '$client.lastName',
        profilePicture: '$client.profilePicture'
      },
      vendor: {
        _id: '$vendor._id',
        firstName: '$vendor.firstName',
        lastName: '$vendor.lastName',
        profilePicture: '$vendor.profilePicture'
      },
      messageCount: 1,
      lastMessage: 1
    }
  };

  const countPipeline = [...basePipeline, { $count: 'total' }];
  const resultsPipeline = [
    ...basePipeline,
    projectStage,
    { $sort: { createdAt: -1 } },
    { $skip: skip },
    { $limit: limit }
  ];

  const [countRes, results] = await Promise.all([
    Booking.aggregate(countPipeline),
    Booking.aggregate(resultsPipeline)
  ]);

  const total = countRes[0]?.total || 0;

  return res.status(200).json({
    status: 'success',
    total,
    page,
    totalPages: Math.ceil(total / limit) || 0,
    results: results.length,
    data: results
  });
});

// Update booking (only certain fields should be editable)
const updateBooking = catchAsync(async (req, res) => {
  const allowedUpdates = ['checkIn', 'checkOut', 'guests', 'status'];
  const updates = {};

  for (const key of allowedUpdates) {
    if (req.body[key] !== undefined) {
      updates[key] = req.body[key];
    }
  }

  const booking = await Booking.findOneAndUpdate(
    { _id: req.params.id, isDeleted: false },
    updates,
    { new: true, runValidators: true }
  );

  if (!booking) {
    return next(new AppError('Booking Not Found', 404));
  }
  res.locals.dataId = booking._id; // Store the ID of the updated booking in res.locals

  return res.status(200).json({ message: 'Booking updated', booking });
});

// Soft delete booking
const deleteBooking = catchAsync(async (req, res) => {
  const booking = await Booking.findOneAndUpdate(
    { _id: req.params.id },
    { isDeleted: true },
    { new: true }
  );

  if (!booking) {
    return next(new AppError('Booking Not Found', 404));
  }

  return res.status(200).json({ message: 'Booking deleted (soft)', booking });
});

const paymentByadmintoVendor = catchAsync(async (req, res) => {
  const { amount } = req.body;
  if (!amount) {
    return next(new AppError('Invalid request', 400, { amount: 'Amount is required' }));
  }

  const booking = await Booking.findOne({ _id: req.params.id, status: 'completed' }).populate(
    'service',
    'vendorId'
  );

  if (!booking) {
    return next(new AppError('Booking Not Found', 404));
  }

  if (booking?.paymentStatus === true) {
    return next(new AppError('Payment already done', 400));
  }

  /// //////find vendor stripe id and transfer amount to vendor account
  const user = await User.findById(booking?.service?.vendorId).select(
    'stripeAccountId',
    'accountStatus'
  );
  if (!user) {
    return next(new AppError('Vendor not found', 404));
  }
  const stripeAccountId = user?.stripeAccountId;
  if (!stripeAccountId) {
    return next(new AppError('Stripe account ID not found for vendor', 404));
  }

  if (user?.accountStatus === 'pending') {
    return next(new AppError('Vendor Stripe account is not complete', 400));
  }
  if (user?.accountStatus === 'inactive') {
    return next(new AppError('Vendor Stripe account is inactive', 400));
  }

  const paymentIntent = await stripe.paymentIntents.create({
    amount: Math.round(amount * 100),
    currency: 'usd',
    payment_method_types: ['card'],
    transfer_data: {
      destination: stripeAccountId
    }
  });
  const capturePayment = await stripe.paymentIntents.capture(paymentIntent.id, {
    amount: booking?.amount * 100
  });

  booking.paymentStatus = true;
  await booking.save();

  return res.status(200).json({ message: 'Payment processed successfully', booking });
});

const getRefundDataOfBooking = catchAsync(async (req, res, next) => {
  const bookingId = req.params.id;
  const findbooking = await Booking.findOne({ _id: bookingId, status: 'booked' })
    .populate('service', 'vendorId')
    .populate({
      path: 'service',
      populate: {
        path: 'vendorId'
      }
    });
  if (!findbooking) {
    return next(new AppError('Booking not found', 404));
  }
  let amountafterfee = findbooking.totalPrice;

  if (findbooking.service.vendorId.customPricingPercentage) {
    const fee =
      (findbooking.totalPrice * findbooking.service.vendorId.customPricingPercentage) / 100;
    amountafterfee = findbooking.totalPrice - fee;
  } else {
    const pricing = await Pricing.findOne({});
    if (pricing) {
      const fee = (findbooking.totalPrice * pricing.pricingPercentage) / 100;
      amountafterfee = findbooking.totalPrice - fee;
    } else {
      console.log('No pricing found, using total price as amount after fee');
    }
  }

  res.status(200).json({
    status: 'success',
    data: {
      amountafterfee,
      totalBookingAmount: findbooking.totalPrice
    }
  });
});

const refundAmount = catchAsync(async (req, res, next) => {
  const bookingId = req.params.id;
  const { amount, refundType = 'Full' } = req.body;
  console.log(amount, refundType, 'this is amount and refund type');

  const findbooking = await Booking.findOne({ _id: bookingId, status: 'booked' })
    .populate('service', 'vendorId')
    .populate({
      path: 'service',
      populate: {
        path: 'vendorId'
      }
    });
  if (!findbooking) {
    return next(new AppError('Booking not found', 404));
  }
  let amountafterfee = findbooking.totalPrice;

  if (findbooking.service.vendorId.customPricingPercentage) {
    const fee =
      (findbooking.totalPrice * findbooking.service.vendorId.customPricingPercentage) / 100;
    amountafterfee = findbooking.totalPrice - fee;
  } else {
    const pricing = await Pricing.findOne({});
    if (pricing) {
      const fee = (findbooking.totalPrice * pricing.pricingPercentage) / 100;
      amountafterfee = findbooking.totalPrice - fee;
    } else {
      console.log('No pricing found, using total price as amount after fee');
    }
  }
  let refunds = [];
  const paymentHistory = await PayHistory.find({ bookingId: findbooking._id, status: 'Paid' });
  if (!paymentHistory || paymentHistory.length === 0) {
    return next(new AppError('Payment history not found for this booking', 404));
  }

  if (refundType === 'Full') {
    let remaining = Math.round(amountafterfee * 100);
    for (let payment of paymentHistory) {
      if (remaining <= 0) break;
      console.log('payment....1', payment.totalAmount * 100);
      const refundable = Math.min(remaining, Math.round(payment.totalAmount * 100));
      console.log('refundable....1', refundable);
      const refunded = await refundPaymentIntent({
        paymentIntentId: payment.payoutId,
        amount: refundable
      });
      if (refunded?.status === 'succeeded') {
        refunds.push(refunded);
        remaining -= refundable;
      }
    }
    await PayHistory.create({
      payoutId: refunds.map((r) => r.id).join(', '),
      customerId: findbooking?.user,
      bookingId: findbooking._id,
      bank: refunds[0]?.cardDetails?.brand || 'N/A',
      totalAmount: amountafterfee,
      status: 'Refunded',
      refundType: 'Full'
    });
    findbooking.cancelReason = req.body.cancelReason;
    findbooking.status = 'canceled';
    await findbooking.save();
    await syncReferralCommissionAfterRefund(findbooking, amountafterfee, true, req.user._id);

    // Notify customer about full refund
    const cancelReason = req.body.cancelReason || 'No reason provided';
    sendNotification({
      userId: findbooking?.user,
      title: 'Booking Refund Processed',
      message: `A full refund of $${Number(amountafterfee).toFixed(2)} has been processed for your booking. Reason: ${cancelReason}`,
      type: 'booking',
      fortype: 'booking_refund',
      permission: 'bookings',
      linkUrl: `/user-dashboard/user-finance?tab=1`
    });
  } else if (refundType === 'Partial') {
    if (!amount || amount <= 0) {
      return next(
        new AppError('Invalid request', 400, { amount: 'Amount must be greater than 0' })
      );
    }
    if (amount > amountafterfee) {
      return next(
        new AppError('Invalid request', 400, { amount: 'Amount exceeds refundable amount' })
      );
    }
    let remaining = Math.round(amount * 100);
    for (let payment of paymentHistory) {
      if (remaining <= 0) break;
      const refundable = Math.min(remaining, Math.round(payment.totalAmount * 100));
      const refunded = await refundPaymentIntent({
        paymentIntentId: payment.payoutId,
        amount: refundable
      });
      if (refunded?.status === 'succeeded') {
        refunds.push(refunded);
        remaining -= refundable;
      }
    }

    await PayHistory.create({
      payoutId: refunds.map((r) => r.id).join(', '),
      customerId: findbooking?.user,
      bookingId: findbooking._id,
      bank: refunds[0]?.cardDetails?.brand || 'N/A',
      totalAmount: amount,
      status: 'Refunded',
      refundType: 'Partial'
    });
    const vendorAmount = amountafterfee - amount;
    const transfer = await maintoConnect({
      vendor: findbooking.service.vendorId,
      amountInCents: Math.round(vendorAmount * 100)
    });
    if (transfer) {
      await Payment.create({
        booking: findbooking._id.toString(),
        vendorId: findbooking.service.vendorId._id.toString(),
        amount: vendorAmount,
        status: 'completed'
      });
    } else {
      await Payment.create({
        booking: findbooking._id.toString(),
        vendorId: findbooking.service.vendorId._id.toString(),
        amount: vendorAmount,
        status: 'pending'
      });
    }
    findbooking.status = 'canceled';
    findbooking.cancelReason = req.body.cancelReason;
    await findbooking.save();
    await syncReferralCommissionAfterRefund(findbooking, amount, false, req.user._id);

    // Notify customer about partial refund
    const cancelReason = req.body.cancelReason || 'No reason provided';
    sendNotification({
      userId: findbooking?.user,
      title: 'Partial Refund Processed',
      message: `A partial refund of $${Number(amount).toFixed(2)} has been processed for your booking. Reason: ${cancelReason}`,
      type: 'booking',
      fortype: 'venue_cancellation',
      permission: 'bookings',
      linkUrl: `/user-dashboard/user-finances?tab=1`
    });
  }

  res.status(200).json({
    status: 'success',
    data: {
      refund: refunds
    }
  });
});

const extendBooking = catchAsync(async (req, res, next) => {
  const { bookingId } = req.params;
  const { endDate, startDate, addOnServices = [], timezone } = req.body;

  console.log(req.body, 'this is body of extend booking');
  const findbooking = await Booking.findOne({ _id: bookingId, status: 'booked' })
    .populate('service')
    .populate('user')
    .populate({
      path: 'service',
      populate: {
        path: 'vendorId'
      }
    });
  if (!findbooking) {
    return next(new AppError('Booking not found', 404));
  }

  if (req.user.role === 'customer' && findbooking.user._id.toString() !== req.user._id.toString()) {
    return next(new AppError('You are not authorized to extend this booking', 403));
  }
  console.log(findbooking?.service?.vendorId, req.user._id.toString(), 'this is vendor id');
  if (
    req.user.role === 'vendor' &&
    findbooking?.service?.vendorId?._id.toString() !== req.user._id.toString()
  ) {
    return next(new AppError('You are not authorized to extend this booking', 403));
  }

  if (req.user.role !== 'admin') {
    const pendingRequest = await Extensionbooking.findOne({
      bookingId: findbooking._id,
      request: 'pending',
      $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }]
    });
    if (pendingRequest) {
      return next(
        new AppError(
          'This booking already has a change request waiting for a response. Cancel it or wait for a reply before sending another.',
          400
        )
      );
    }
    if (new Date(findbooking.checkOut) <= new Date()) {
      return next(new AppError('This booking has already ended and can no longer be changed.', 400));
    }
    const minHours = extensionPayments.getMinHoursBeforeCheckIn();
    if (minHours > 0 && new Date(findbooking.checkIn).getTime() - Date.now() < minHours * 3600 * 1000) {
      return next(
        new AppError(
          `Changes must be requested at least ${minHours} hours before check-in. Please message the host instead.`,
          400
        )
      );
    }
  }

  const windowError = extensionPayments.validateChangeWindow(findbooking, startDate, endDate);
  if (windowError) {
    return next(new AppError(windowError, 400));
  }

  // The window can move, so any overlap with another booking or blocked time is a conflict
  const existingBooking = await Booking.findOne({
    service: findbooking.service._id,
    status: { $in: ['pending', 'booked'] },
    _id: { $ne: findbooking._id },
    checkIn: { $lt: new Date(endDate) },
    checkOut: { $gt: new Date(startDate) }
  });
  const checkCalendar = await Calendar.findOne({
    $or: [
      {
        serviceId: findbooking.service._id,
        start: { $lt: new Date(endDate) },
        end: { $gt: new Date(startDate) }
      },
      {
        userId: findbooking?.service?.vendorId?._id.toString(),
        start: { $lt: new Date(endDate) },
        end: { $gt: new Date(startDate) }
      }
    ]
  });

  if (existingBooking) {
    return next(new AppError('This service is already booked for the selected dates.', 400));
  }
  if (checkCalendar) {
    return next(
      new AppError('This service is already booked or reserved for the selected dates.', 400)
    );
  }

  // Check buffer time availability for extension (vendor-side check)
  const bufferCheck = await checkBufferTimeAvailability(
    new Date(startDate),
    new Date(endDate),
    findbooking.service._id,
    findbooking.service.bufferTime || 0,
    findbooking.service.bufferTimeUnit || 'minutes',
    findbooking.service.durationUnit || 'hours',
    findbooking.service.minimumDuration || 0,
    timezone,
    findbooking._id
  );

  if (!bufferCheck.available) {
    return next(new AppError(bufferCheck.reason, 400));
  }

  // A changed window must still cover some of the service's open hours. An add-on-only change keeps
  // the booked window, and it is skipped if the booked window itself doesn't measure (e.g. timezone).
  const windowMoved =
    new Date(startDate).getTime() !== new Date(findbooking.checkIn).getTime() ||
    new Date(endDate).getTime() !== new Date(findbooking.checkOut).getTime();
  if (windowMoved && ['hourly', 'daily'].includes(findbooking.service.pricingModel)) {
    const openHours = (from, to) =>
      checkBookingDatesForExtension(
        from,
        to,
        findbooking.service.pricingModel,
        findbooking.service.serviceDays,
        timezone || 'UTC'
      );
    const newbookingduration = openHours(startDate, endDate);
    const bookedDuration = openHours(findbooking.checkIn, findbooking.checkOut);
    if (bookedDuration > 0 && newbookingduration <= 0) {
      return next(
        new AppError('The new dates must fall within the days and hours this service is open.', 400)
      );
    }
  }

  const previousPrice = getServiceBookingPrice(
    findbooking.service.pricingModel,
    new Date(findbooking.checkIn),
    new Date(findbooking.checkOut),
    findbooking.service.serviceDays,
    // Add-ons already on the booking are stored in servicePrice; leaving them out would charge them again
    findbooking.servicePrice || [],
    (serviceInfo = {
      timezone
    })
  );
  console.log('this is findbooking', findbooking);
  const currentPrice = getServiceBookingPrice(
    findbooking.service.pricingModel,
    new Date(startDate),
    new Date(endDate),
    findbooking.service.serviceDays,
    addOnServices,
    (serviceInfo = {
      timezone
    })
  );

  console.log('this is previous price', previousPrice, 'this is current price', currentPrice);
  const { chargeAmount, refundAmount, taxAmount, taxRate, deltaBase, deltaTotal } =
    extensionPayments.planExtensionPayment(
      previousPrice,
      currentPrice,
      extensionPayments.getTaxRate(findbooking)
    );
  const windowUnchanged =
    new Date(startDate).getTime() === new Date(findbooking.checkIn).getTime() &&
    new Date(endDate).getTime() === new Date(findbooking.checkOut).getTime();
  if (windowUnchanged && deltaBase === 0) {
    return next(new AppError('Nothing about this booking has changed.', 400));
  }
  // The booking's stored total includes tax (and any discount), so the new total is that total plus
  // the tax-inclusive change rather than the freshly computed pre-tax price
  const newBookingTotal = parseFloat(((findbooking.totalPrice || 0) + deltaTotal).toFixed(2));
  const totalPriceforConfirm = chargeAmount;
  let paymentIntent = null;

  if (refundAmount > 0) {
    const refundableCents = await extensionPayments.getRefundableCents(findbooking);
    if (refundableCents < extensionPayments.toCents(refundAmount)) {
      return next(
        new AppError(
          'This change lowers the price, but the refund cannot be issued automatically for this booking. Please contact support.',
          400
        )
      );
    }
  }

  // Customer and admin changes are paid on the saved card. Vendor-created changes are charged only
  // when the customer accepts, so a vendor action never places a hold on the customer's card.
  if (chargeAmount > 0 && req.user.role !== 'vendor') {
    const payer = findbooking.user;
    // A customer may pay with a card they just entered instead of the one on file
    const newCardId = req.user.role === 'customer' ? req.body.paymentMethodid : undefined;
    const keepNewCard = req.body.saveCard !== false && req.body.saveCard !== 'false';
    let paymentMethodId;
    let payerStripeId = payer?.stripeCustomerId;
    try {
      if (newCardId) {
        if (!isStripePaymentMethodId(newCardId)) {
          return next(new AppError('That card could not be read. Please enter it again.', 400));
        }
        if (!payerStripeId) {
          const stripeCustomer = await createCustomer({
            email: payer.email,
            name: `${payer.firstName || ''} ${payer.lastName || ''}`.trim()
          });
          payerStripeId = stripeCustomer.id;
          await Customer.findByIdAndUpdate(payer._id, { $set: { stripeCustomerId: payerStripeId } });
        }
        await attachPaymentMethod({ paymentMethodId: newCardId, customerId: payerStripeId });
        paymentMethodId = newCardId;
      } else {
        paymentMethodId = (await getSavedCard(payer))?.id;
      }
    } catch (err) {
      console.error('Could not prepare the card for the change:', err.message);
      return next(new AppError(extensionPayments.describePaymentError(err), 402));
    }
    if (!paymentMethodId) {
      return next(
        new AppError('There is no saved card on your account. Please enter a card to pay for this change.', 400)
      );
    }

    try {
      paymentIntent = await createPaymentIntents({
        amount: Math.round(totalPriceforConfirm * 100),
        currency: 'usd',
        paymentMethodId,
        customerId: payerStripeId,
        instantBookingCheck: req.user.role === 'admin'
      });
    } catch (err) {
      console.error('Extension payment failed:', err.message);
      if (newCardId && !keepNewCard) {
        await stripe.paymentMethods.detach(newCardId).catch(() => {});
      }
      return next(new AppError(extensionPayments.describePaymentError(err), 402));
    }
    if (newCardId) {
      try {
        if (keepNewCard) {
          await Customer.findByIdAndUpdate(payer._id, { $set: { paymentMethodid: newCardId } });
          await updateCustomer({ stripeCustomerId: payerStripeId, paymentMethodid: newCardId });
        } else {
          // The authorization is already placed, so removing the card does not affect it
          await stripe.paymentMethods.detach(newCardId);
        }
      } catch (err) {
        console.error('Could not finish saving or removing the new card:', err.message);
      }
    }
    if (!extensionPayments.isIntentUsable(paymentIntent)) {
      try {
        await cancelPaymentIntent({ paymentIntentId: paymentIntent.id });
      } catch (cancelErr) {
        console.error('Could not release unusable extension intent:', cancelErr.message);
      }
      return next(
        new AppError(extensionPayments.describePaymentError('requires_action'), 402)
      );
    }
  }
  console.log('this is payment intent for extension', paymentIntent);

  const paymentFields = {
    paymentStatus: paymentIntent
      ? paymentIntent.status === 'succeeded'
        ? 'captured'
        : 'authorized'
      : 'none',
    refundAmount,
    taxAmount,
    taxRate,
    expiresAt: req.user.role === 'admin' ? null : extensionPayments.buildExpiresAt(),
    baseline: {
      checkIn: findbooking.checkIn,
      checkOut: findbooking.checkOut,
      totalPrice: findbooking.totalPrice
    },
    consent: {
      amount: chargeAmount,
      termsVersion: req.body.consentTermsVersion,
      acceptedAt: new Date()
    }
  };

  let extensionBooking;
  if (req.user.role === 'customer') {
    extensionBooking = await Extensionbooking.create({
      bookingId: findbooking._id,
      endDate,
      startDate,
      request: 'pending',
      newChargeAmount: totalPriceforConfirm,
      totalAmount: newBookingTotal,
      paymentIntentId: paymentIntent?.id,
      amount: currentPrice,
      vendorId: findbooking?.service?.vendorId?._id,
      customerId: findbooking?.user?._id,
      servicePrice: addOnServices,
      requestBy: req.user._id,
      ...paymentFields
    });
    console.log('this is extension booking', findbooking?.service?.vendorId?._id);
    sendNotification({
      userId: findbooking?.service?.vendorId?._id,
      title: 'Booking Extension Request',
      message: `${findbooking?.user?.firstName} ${findbooking?.user?.lastName} has requested to change their booking until ${new Date(endDate).toLocaleDateString()}.${chargeAmount > 0 ? ` The customer's card is authorized for $${chargeAmount.toFixed(2)}${taxAmount > 0 ? ` (includes $${taxAmount.toFixed(2)} tax)` : ''} and is charged only if you accept.` : ''} Please respond within ${extensionPayments.getExpiryHours()} hours or the request expires.`,
      type: 'booking',
      fortype: 'booking_extension',
      permission: 'bookings',
      linkUrl: `/vendor-dashboard/extend-requests`
    });
  } else if (req.user.role === 'vendor') {
    // Vendor creates extension request - needs customer approval
    extensionBooking = await Extensionbooking.create({
      bookingId: findbooking._id,
      endDate,
      startDate,
      request: 'pending',
      newChargeAmount: totalPriceforConfirm,
      totalAmount: newBookingTotal,
      paymentIntentId: paymentIntent?.id,
      amount: currentPrice,
      vendorId: findbooking?.service?.vendorId?._id,
      customerId: findbooking?.user?._id,
      requestBy: req.user._id,
      servicePrice: addOnServices,
      ...paymentFields,
      consent: undefined
    });
    sendNotification({
      userId: findbooking?.user?._id,
      title: 'Booking Extension Request from Vendor',
      message: `${req.user?.firstName} ${req.user?.lastName} has requested to change your booking until ${new Date(endDate).toLocaleDateString()}.${chargeAmount > 0 ? ` If you accept, your card will be charged $${chargeAmount.toFixed(2)}${taxAmount > 0 ? ` (includes $${taxAmount.toFixed(2)} tax)` : ''}.` : ''}${refundAmount > 0 ? ` If you accept, $${refundAmount.toFixed(2)} will be refunded to you.` : ''} Please respond within ${extensionPayments.getExpiryHours()} hours or the request expires.`,
      type: 'booking',
      fortype: 'booking_extension',
      permission: 'bookings',
      linkUrl: `/user-dashboard/user-booking?tab=5`
    });
  } else if (req.user.role === 'admin') {
    // Admin directly approves extension
    extensionBooking = await Extensionbooking.create({
      bookingId: findbooking._id,
      endDate,
      startDate,
      request: 'accept',
      newChargeAmount: totalPriceforConfirm,
      totalAmount: newBookingTotal,
      paymentIntentId: paymentIntent?.id,
      amount: currentPrice,
      vendorId: findbooking?.service?.vendorId?._id,
      customerId: findbooking?.user?._id,
      servicePrice: addOnServices,
      requestBy: req.user._id,
      ...paymentFields
    });
    if (paymentIntent && paymentIntent.status === 'succeeded') {
      await PayHistory.create({
        payoutId: paymentIntent?.id,
        customerId: findbooking?.user?._id,
        bookingId: findbooking._id,
        bank: paymentIntent?.cardDetails?.brand || 'N/A',
        totalAmount: Math.round(paymentIntent?.amount / 100),
        status: 'Paid',
        extensionRequestId: extensionBooking._id
      });

      findbooking.checkOut = endDate;
      findbooking.checkIn = startDate;
      findbooking.totalPrice = newBookingTotal;
      findbooking.taxAmount = parseFloat(((findbooking.taxAmount || 0) + Math.sign(deltaTotal) * taxAmount).toFixed(2));
      findbooking.basePrice = parseFloat(((findbooking.basePrice || 0) + deltaBase).toFixed(2));

      findbooking.servicePrice = addOnServices;
      console.log('this is findbooking before save', findbooking);
      await findbooking.save();
    }
    // Notify customer
    sendNotification({
      userId: findbooking?.user?._id,
      title: 'Booking Extension Confirmed by Admin',
      message: `Your booking extension has been confirmed by admin until ${new Date(endDate).toLocaleDateString()}`,
      type: 'booking',
      fortype: 'booking_extension_accepted',
      permission: 'bookings',
      linkUrl: `/user-dashboard/user-booking-details/${findbooking._id}`
    });
    // Notify vendor
    sendNotification({
      userId: findbooking?.service?.vendorId?._id,
      title: 'Booking Extension Confirmed by Admin',
      message: `Booking extension for ${findbooking?.user?.firstName} ${findbooking?.user?.lastName} has been confirmed by admin until ${new Date(endDate).toLocaleDateString()}`,
      type: 'booking',
      fortype: 'booking_extension_accepted',
      permission: 'bookings',
      linkUrl: `/vendor-dashboard/confirm-booking-details/${findbooking._id}`
    });
  }

  res.status(201).json({
    status: 'success',
    message: 'Booking extended successfully',
    data: {
      extensionBooking
    }
  });
});

// The payment already went through in Stripe, so a failure to write the history row must not undo the change
const recordPayment = async (data) => {
  try {
    await PayHistory.create(data);
  } catch (err) {
    console.error('Could not record extension payment history:', err.message);
  }
};

const money = (value) => `$${Number(value || 0).toFixed(2)}`;

const acceptorRejectExtension = catchAsync(async (req, res, next) => {
  const { extensionId } = req.params;
  const { action, consentTermsVersion } = req.body; // action: 'accept' or 'reject'
  const reason = String(req.body.reason || '').trim().slice(0, 500);

  const extensionRequest = await Extensionbooking.findById(extensionId)
    .populate('bookingId')
    .populate('customerId')
    .populate('vendorId');

  if (!extensionRequest) {
    return next(new AppError('Extension request not found', 404));
  }

  // Check authorization
  if (
    req.user.role === 'vendor' &&
    extensionRequest.vendorId._id.toString() !== req.user._id.toString()
  ) {
    return next(new AppError('You are not authorized to manage this extension request', 403));
  }
  if (
    req.user.role === 'customer' &&
    extensionRequest.customerId._id.toString() !== req.user._id.toString()
  ) {
    return next(new AppError('You are not authorized to manage this extension request', 403));
  }

  if (!['accept', 'reject'].includes(action)) {
    return next(new AppError('Invalid action', 400));
  }
  if (extensionRequest.request !== 'pending') {
    return next(new AppError(`This request was already ${extensionRequest.request}`, 400));
  }
  const requesterId = String(extensionRequest.requestBy?._id ?? extensionRequest.requestBy);
  if (action === 'accept' && req.user.role !== 'admin' && requesterId === String(req.user._id)) {
    return next(new AppError('You cannot accept your own request', 403));
  }

  if (extensionPayments.isExpired(extensionRequest)) {
    await expireExtensionRequest(extensionRequest._id);
    return next(
      new AppError('This change request has expired. Please send a new request.', 400)
    );
  }

  const chargeAmount = Number(extensionRequest.newChargeAmount || 0);
  const refundAmount = Number(extensionRequest.refundAmount || 0);
  const requestedByVendor = String(extensionRequest.vendorId._id) === requesterId;
  let moneyNote = '';

  // Claim the request before any money moves so a double click or retry can't charge or refund twice
  const claimRequest = async () =>
    Boolean(
      await Extensionbooking.findOneAndUpdate(
        { _id: extensionRequest._id, request: 'pending' },
        { request: 'processing' }
      )
    );
  const releaseClaim = () =>
    Extensionbooking.updateOne(
      { _id: extensionRequest._id, request: 'processing' },
      { request: 'pending' }
    );

  if (action === 'accept') {
    const booking = await Booking.findById(extensionRequest.bookingId);
    if (!booking || booking.status !== 'booked') {
      return next(new AppError('This booking can no longer be changed', 400));
    }

    // The price was worked out against the booking as it was then; refuse if it has changed since
    const baseline = extensionRequest.baseline;
    if (
      baseline?.totalPrice != null &&
      (new Date(baseline.checkIn).getTime() !== new Date(booking.checkIn).getTime() ||
        new Date(baseline.checkOut).getTime() !== new Date(booking.checkOut).getTime() ||
        Math.abs(Number(baseline.totalPrice) - Number(booking.totalPrice)) > 0.005)
    ) {
      await expireExtensionRequest(extensionRequest._id, {
        reason: 'the booking was changed after it was sent'
      });
      return next(
        new AppError(
          'The booking changed after this request was sent, so it was closed. Please send a new request.',
          409
        )
      );
    }

    if (!(await claimRequest())) {
      return next(new AppError('This request is already being handled', 409));
    }

    try {
      if (extensionRequest.paymentIntentId) {
        // Hold placed when the change was requested: charge it now
        const heldIntent = await stripe.paymentIntents.retrieve(extensionRequest.paymentIntentId);
        let capturedPayment = heldIntent;
        if (heldIntent.status === 'requires_capture') {
          capturedPayment = await capturePaymentIntent({
            paymentIntentId: extensionRequest.paymentIntentId
          });
        } else if (heldIntent.status !== 'succeeded') {
          throw new Error('The hold on the card is no longer available');
        }
        await recordPayment({
          payoutId: capturedPayment?.id,
          customerId: extensionRequest?.customerId?._id,
          bookingId: extensionRequest?.bookingId?._id,
          bank: capturedPayment?.payment_method?.card?.brand || 'N/A',
          totalAmount: Math.round(capturedPayment?.amount / 100),
          status: 'Paid',
          extensionRequestId: extensionRequest._id
        });
        extensionRequest.paymentStatus = 'captured';
      } else if (chargeAmount > 0) {
        // Vendor-created change: the customer's acceptance is what authorizes the charge
        const customer = extensionRequest.customerId;
        const paymentIntent = await createPaymentIntents({
          amount: extensionPayments.toCents(chargeAmount),
          currency: 'usd',
          paymentMethodId: (await getSavedCard(customer))?.id,
          customerId: customer?.stripeCustomerId,
          instantBookingCheck: true
        });
        if (paymentIntent.status !== 'succeeded') {
          await cancelPaymentIntent({ paymentIntentId: paymentIntent.id }).catch(() => {});
          throw new Error('requires_action');
        }
        extensionRequest.paymentIntentId = paymentIntent.id;
        await recordPayment({
          payoutId: paymentIntent.id,
          customerId: customer?._id,
          bookingId: booking._id,
          bank: paymentIntent?.cardDetails?.brand || 'N/A',
          totalAmount: Math.round(paymentIntent.amount / 100),
          status: 'Paid',
          extensionRequestId: extensionRequest._id
        });
        extensionRequest.paymentStatus = 'captured';
      } else if (refundAmount > 0) {
        const refunds = await extensionPayments.refundBookingAmount(
          booking,
          extensionPayments.toCents(refundAmount),
          { extensionRequestId: String(extensionRequest._id), bookingId: String(booking._id) }
        );
        await recordPayment({
          payoutId: refunds.map((r) => r.id).join(', '),
          customerId: extensionRequest.customerId?._id,
          bookingId: booking._id,
          bank: 'N/A',
          totalAmount: refundAmount,
          status: 'Refunded',
          refundType: 'Partial',
          extensionRequestId: extensionRequest._id
        });
        extensionRequest.paymentStatus = 'refunded';
      }
    } catch (err) {
      console.error('Extension payment failed on accept:', err.message);
      const heldPaymentFailed = Boolean(extensionRequest.paymentIntentId);
      const customerAccepting = req.user.role === 'customer';

      if (heldPaymentFailed) {
        // The held payment can no longer be collected (for example the hold lapsed): close the request
        const closed = await Extensionbooking.findOneAndUpdate(
          { _id: extensionRequest._id, request: 'processing' },
          { request: 'expired', paymentStatus: 'failed' }
        );
        if (closed) {
          sendNotification({
            userId: extensionRequest.customerId?._id,
            title: 'Booking Change Payment Failed',
            message: `The payment of ${money(chargeAmount)} for your booking change could not be collected, so the change was not applied and you were not charged. Please send a new request.`,
            type: 'booking',
            fortype: 'booking_extension_rejected',
            permission: 'bookings',
            linkUrl: '/user-dashboard/user-booking?tab=5'
          });
        }
        return next(
          new AppError(
            customerAccepting
              ? extensionPayments.describePaymentError(err)
              : "The customer's payment could not be collected, so this request was closed and the booking was not changed.",
            402
          )
        );
      }
      // Nothing was charged: put the request back to pending so it can be retried (for example with a new card)
      await releaseClaim();
      return next(
        new AppError(
          customerAccepting
            ? extensionPayments.describePaymentError(err)
            : 'The payment or refund for this change could not be completed. Please try again or contact support.',
          402
        )
      );
    }

    extensionRequest.request = 'accept';
    if (requestedByVendor && req.user.role === 'customer') {
      extensionRequest.consent = {
        amount: chargeAmount,
        termsVersion: consentTermsVersion,
        acceptedAt: new Date()
      };
    }
    // Money has moved: record that first so a later failure can never cause a second charge
    await Extensionbooking.updateOne(
      { _id: extensionRequest._id },
      {
        request: 'accept',
        paymentStatus: extensionRequest.paymentStatus,
        paymentIntentId: extensionRequest.paymentIntentId,
        consent: extensionRequest.consent
      }
    );
    try {
      booking.checkIn = extensionRequest.startDate;
      booking.checkOut = extensionRequest.endDate;
      // New total = the total the request was priced against plus the tax-inclusive change that was
      // charged or refunded; requests without that snapshot keep the amount stored on the request
      const signedChange = chargeAmount > 0 ? chargeAmount : -refundAmount;
      if (extensionRequest.baseline?.totalPrice != null) {
        const signedTax = signedChange === 0 ? 0 : Math.sign(signedChange) * Number(extensionRequest.taxAmount || 0);
        booking.totalPrice = parseFloat((Number(extensionRequest.baseline.totalPrice) + signedChange).toFixed(2));
        booking.taxAmount = parseFloat(((booking.taxAmount || 0) + signedTax).toFixed(2));
        booking.basePrice = parseFloat(((booking.basePrice || 0) + signedChange - signedTax).toFixed(2));
      } else {
        booking.totalPrice = extensionRequest.totalAmount;
      }
      booking.servicePrice = extensionRequest.servicePrice;
      await booking.save();
    } catch (err) {
      console.error(
        `[extension][RECONCILE] payment completed but booking ${booking._id} was not updated for request ${extensionRequest._id}:`,
        err.message
      );
      return next(
        new AppError(
          'The payment went through but the booking could not be updated. Support has been flagged to fix this; you will not be charged again.',
          500
        )
      );
    }

    if (chargeAmount > 0) moneyNote = ` Your card was charged ${money(chargeAmount)} for the change.`;
    if (refundAmount > 0) moneyNote = ` A refund of ${money(refundAmount)} was issued to your original payment method.`;

    // Send notifications based on who approved
    if (req.user.role === 'vendor') {
      // Vendor approved customer's extension request
      sendNotification({
        userId: extensionRequest?.customerId?._id,
        title: 'Booking Extension Accepted',
        message: `Your booking extension request has been accepted by ${req.user?.firstName} ${req.user?.lastName} until ${new Date(extensionRequest.endDate).toLocaleDateString()}.${moneyNote}`,
        type: 'booking',
        fortype: 'booking_extension_accepted',
        permission: 'bookings',
        linkUrl: `/user-dashboard/user-booking?tab=0`
      });
    } else if (req.user.role === 'customer') {
      // Customer approved vendor's extension request
      sendNotification({
        userId: extensionRequest?.vendorId?._id,
        title: 'Booking Extension Accepted',
        message: `${req.user?.firstName} ${req.user?.lastName} has accepted your booking extension request until ${new Date(extensionRequest.endDate).toLocaleDateString()}`,
        type: 'booking',
        fortype: 'booking_extension_accepted',
        permission: 'bookings',
        linkUrl: `/vendor-dashboard/booking-extend/details/${extensionRequest.bookingId}`
      });
    }
  } else {
    // Handle rejection logic
    if (!(await claimRequest())) {
      return next(new AppError('This request is already being handled', 409));
    }
    extensionRequest.request = 'reject';
    extensionRequest.rejectReason = reason;
    if (extensionRequest?.paymentIntentId) {
      try {
        const cancelPaymentIntentd = await cancelPaymentIntent({
          paymentIntentId: extensionRequest?.paymentIntentId
        });
        console.log('cancelPaymentIntent', cancelPaymentIntentd);
        extensionRequest.paymentStatus = 'released';
      } catch (err) {
        // The hold lapses on its own; the rejection must still go through
        console.error('Could not release hold on reject:', err.message);
        extensionRequest.paymentStatus = 'failed';
      }
    }
    if (extensionRequest.paymentStatus === 'released') {
      moneyNote = ' The hold on your card was released and you were not charged.';
    }
    const reasonNote = reason ? ` Reason: ${reason}` : '';

    // Send notifications based on who rejected
    if (req.user.role === 'vendor') {
      // Vendor rejected customer's extension request
      sendNotification({
        userId: extensionRequest?.customerId?._id,
        title: 'Booking Extension Rejected',
        message: `Your booking extension request has been rejected by ${req.user?.firstName} ${req.user?.lastName}.${moneyNote}${reasonNote}`,
        type: 'booking',
        fortype: 'booking_extension_rejected',
        permission: 'bookings',
        linkUrl: `/user-dashboard/user-booking?tab=5`
      });
    } else if (req.user.role === 'customer') {
      // Customer rejected vendor's extension request
      sendNotification({
        userId: extensionRequest?.vendorId?._id,
        title: 'Booking Extension Rejected',
        message: `${req.user?.firstName} ${req.user?.lastName} has rejected your booking extension request.${reasonNote}`,
        type: 'booking',
        fortype: 'booking_extension_rejected',
        permission: 'bookings',
        linkUrl: `/vendor-dashboard/booking-extend/details/${extensionRequest.bookingId}`
      });
    }
  }
  await extensionRequest.save();

  res.status(200).json({
    status: 'success',
    message: `Extension request ${action}ed successfully`,
    data: {
      extensionRequest
    }
  });
});

const getExtensionBooking = catchAsync(async (req, res, next) => {
  const { extensionId } = req.params;

  const extensionBooking = await Extensionbooking.findById(extensionId);
  if (!extensionBooking) {
    return next(new AppError('Extension booking not found', 404));
  }

  res.status(200).json({
    status: 'success',
    data: {
      extensionBooking
    }
  });
});

const extensionsRequestForVendor = catchAsync(async (req, res, next) => {
  const page = parseInt(req.query.page) || 1;
  const limit = parseInt(req.query.limit) || 10;
  const extensionRequests = await Extensionbooking.find({
    request: 'pending',
    vendorId: req.user._id
  })
    .populate('bookingId')
    .populate('customerId')
    .populate({
      path: 'bookingId',
      populate: {
        path: 'service'
      }
    })
    .skip((page - 1) * limit)
    .limit(limit)
    .sort({ createdAt: -1 });
  const totalRequests = await Extensionbooking.countDocuments({
    request: 'pending',
    vendorId: req.user._id
  });

  res.status(200).json({
    status: 'success',
    data: {
      extensionRequests,
      total: totalRequests,
      page,
      totalPages: Math.ceil(totalRequests / limit)
    }
  });
});

const extensionsRequestForCustomer = catchAsync(async (req, res, next) => {
  const page = parseInt(req.query.page) || 1;
  const limit = parseInt(req.query.limit) || 10;
  const extensionRequests = await Extensionbooking.find({
    request: 'pending',
    customerId: req.user._id
  })
    .populate('bookingId')
    .populate('vendorId')
    .populate({
      path: 'bookingId',
      populate: {
        path: 'service'
      }
    })
    .skip((page - 1) * limit)
    .limit(limit)
    .sort({ createdAt: -1 });
  const totalRequests = await Extensionbooking.countDocuments({
    request: 'pending',
    customerId: req.user._id
  });

  res.status(200).json({
    status: 'success',
    data: {
      extensionRequests,
      total: totalRequests,
      page,
      totalPages: Math.ceil(totalRequests / limit)
    }
  });
});

const getBookingExtensionHistory = catchAsync(async (req, res, next) => {
  const { bookingId } = req.params;
  const page = parseInt(req.query.page) || 1;
  const limit = parseInt(req.query.limit) || 10;

  // Customers only see their own bookings' history and vendors only their own; admins see everything
  const filter = { bookingId: bookingId };
  if (req.user.role === 'customer') filter.customerId = req.user._id;
  if (req.user.role === 'vendor') filter.vendorId = req.user._id;

  const extensionHistory = await Extensionbooking.find(filter)
    .populate('customerId')
    .populate('vendorId')
    .sort({ createdAt: -1 })
    .skip((page - 1) * limit)
    .limit(limit);

  const totalHistory = await Extensionbooking.countDocuments(filter);

  res.status(200).json({
    status: 'success',
    data: {
      extensionHistory,
      total: totalHistory,
      page,
      totalPages: Math.ceil(totalHistory / limit)
    }
  });
});

const checkServiceAvailability = catchAsync(async (req, res, next) => {
  const { serviceId } = req.params;
  const { checkIn, checkOut } = req.body;

  if (!checkIn || !checkOut) {
    return next(new AppError('Check-in and check-out dates are required', 400));
  }

  const checkInDate = new Date(checkIn);
  const checkOutDate = new Date(checkOut);

  if (checkInDate >= checkOutDate) {
    return next(new AppError('Check-out date must be after check-in date', 400));
  }

  // Check if listing exists
  const listingExists = await Listing.findById(serviceId).populate('vendorId', 'SleepMode _id');
  if (!listingExists) {
    return next(new AppError('Listing not found', 404));
  }

  // Check if vendor is in sleep mode
  if (listingExists?.vendorId?.SleepMode === true) {
    return res.status(200).json({
      status: 'success',
      available: false,
      reason: 'This listing is currently unavailable because it is in sleep mode'
    });
  }

  // Check for existing bookings
  const existingBooking = await Booking.findOne({
    service: serviceId,
    status: { $in: ['pending', 'booked'] },
    $or: [
      {
        checkIn: { $lt: checkOutDate },
        checkOut: { $gt: checkInDate }
      }
    ]
  });

  if (existingBooking) {
    return res.status(200).json({
      status: 'success',
      available: false,
      reason: 'This service is already booked for the selected dates',
      conflictingBooking: {
        checkIn: existingBooking.checkIn,
        checkOut: existingBooking.checkOut
      }
    });
  }

  // Check calendar for blocked dates
  const checkCalendar = await Calendar.findOne({
    $or: [
      {
        serviceId: serviceId,
        start: { $lt: checkOutDate },
        end: { $gt: checkInDate }
      },
      {
        userId: listingExists?.vendorId?._id.toString(),
        start: { $lt: checkOutDate },
        end: { $gt: checkInDate }
      }
    ]
  });

  if (checkCalendar) {
    return res.status(200).json({
      status: 'success',
      available: false,
      reason: 'This service is already booked or reserved for the selected dates',
      conflictingCalendar: {
        start: checkCalendar.start,
        end: checkCalendar.end,
        title: checkCalendar.title || 'Reserved'
      }
    });
  }

  // Check buffer time availability (vendor-side availability check)
  const bufferCheck = await checkBufferTimeAvailability(
    checkInDate,
    checkOutDate,
    serviceId,
    listingExists.bufferTime || 0,
    listingExists.bufferTimeUnit || 'minutes',
    listingExists.durationUnit || 'hours',
    listingExists.minimumDuration || 0,
    req.body.timezone
  );

  if (!bufferCheck.available) {
    return res.status(200).json({
      status: 'success',
      available: false,
      reason: bufferCheck.reason,
      conflictingBooking: bufferCheck.conflictingBooking
    });
  }

  // Service is available
  return res.status(200).json({
    status: 'success',
    available: true,
    message: 'Service is available for the selected dates',
    service: {
      _id: listingExists._id,
      title: listingExists.title,
      maxGuests: listingExists.maxGuests,
      pricingModel: listingExists.pricingModel,
      bufferTime: listingExists.bufferTime,
      bufferTimeUnit: listingExists.bufferTimeUnit,
      minimumDuration: listingExists.minimumDuration,
      durationUnit: listingExists.durationUnit
    }
  });
});

/**
 * Get service address for a confirmed booking.
 * Only the customer who owns the booking can access the address,
 * and only when the booking status is 'booked' or 'completed'.
 * This is the service/venue address, NOT the vendor's personal address.
 */
const getBookingServiceAddress = catchAsync(async (req, res, next) => {
  const { bookingId } = req.params;

  const booking = await Booking.findById(bookingId);
  if (!booking) {
    return next(new AppError('Booking not found', 404));
  }

  // Security: only the booking customer or admin can access
  if (
    req.user.role !== 'admin' &&
    booking.user.toString() !== req.user._id.toString()
  ) {
    return next(new AppError('Unauthorized to access this booking address', 403));
  }

  // Only reveal address for confirmed or completed bookings
  if (!['booked', 'completed'].includes(booking.status)) {
    return next(new AppError('Service address is only available for confirmed bookings', 403));
  }

  const listing = await Listing.findById(booking.service).select('serviceAddress location title');
  if (!listing) {
    return next(new AppError('Service listing not found', 404));
  }

  // Build address response: the address the service is needed at when the booking has one
  // (non-venue vendors), otherwise serviceAddress (preferred) or fallback to location
  const eventLoc = booking.eventLocation;
  const hasEventLocation = !!eventLoc?.address;
  const coordinates = hasEventLocation ? eventLoc : listing.location;
  let address = null;
  if (hasEventLocation) {
    address = {
      street: eventLoc.address,
      city: eventLoc.city,
      state: eventLoc.state,
      postalCode: eventLoc.postalCode,
      country: eventLoc.country,
      formattedAddress: formatEventLocation(eventLoc)
    };
  } else if (listing.serviceAddress && listing.serviceAddress.street) {
    address = {
      street: listing.serviceAddress.street,
      city: listing.serviceAddress.city,
      state: listing.serviceAddress.state,
      postalCode: listing.serviceAddress.postalCode,
      country: listing.serviceAddress.country,
      formattedAddress: listing.serviceAddress.formattedAddress
    };
  } else if (listing.location && listing.location.address) {
    address = {
      street: listing.location.address,
      city: listing.location.city,
      state: listing.location.state,
      postalCode: listing.location.postalCode,
      country: listing.location.country,
      formattedAddress: [
        listing.location.address,
        listing.location.city,
        listing.location.state,
        listing.location.country,
        listing.location.postalCode
      ].filter(Boolean).join(', ')
    };
  }

  let mapLink = '';
  if (coordinates?.latitude && coordinates?.longitude) {
    mapLink = `https://www.google.com/maps?q=${coordinates.latitude},${coordinates.longitude}`;
  } else if (address?.formattedAddress) {
    mapLink = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address.formattedAddress)}`;
  }

  return res.status(200).json({
    status: 'success',
    data: {
      bookingId: booking._id,
      serviceTitle: listing.title,
      serviceAddress: address,
      mapLink,
      latitude: coordinates?.latitude,
      longitude: coordinates?.longitude
    }
  });
});

const cancelExtensionRequest = catchAsync(async (req, res, next) => {
  const { extensionId } = req.params;

  const extensionRequest = await Extensionbooking.findById(extensionId)
    .populate('vendorId')
    .populate('customerId');

  if (!extensionRequest) {
    return next(new AppError('Extension request not found', 404));
  }

  // Only the requester can cancel their own request
  if (extensionRequest.requestBy.toString() !== req.user._id.toString()) {
    return next(new AppError('You can only cancel your own extension requests', 403));
  }

  if (extensionRequest.request !== 'pending') {
    return next(new AppError('Only pending extension requests can be cancelled', 400));
  }

  // Cancel the Stripe payment intent if present
  if (extensionRequest.paymentIntentId) {
    await cancelPaymentIntent({ paymentIntentId: extensionRequest.paymentIntentId });
    extensionRequest.paymentStatus = 'released';
  }

  extensionRequest.request = 'cancelled';
  await extensionRequest.save();

  // Notify the other party
  if (req.user.role === 'customer') {
    sendNotification({
      userId: extensionRequest.vendorId?._id,
      title: 'Booking Extension Cancelled',
      message: `${req.user.firstName} ${req.user.lastName} has cancelled their booking extension request`,
      type: 'booking',
      fortype: 'booking_extension_rejected',
      permission: 'bookings',
      linkUrl: `/vendor-dashboard/extend-requests`
    });
  } else if (req.user.role === 'vendor') {
    sendNotification({
      userId: extensionRequest.customerId?._id,
      title: 'Booking Extension Cancelled',
      message: `${req.user.firstName} ${req.user.lastName} has cancelled their booking extension request`,
      type: 'booking',
      fortype: 'booking_extension_rejected',
      permission: 'bookings',
      linkUrl: `/user-dashboard/user-booking?tab=5`
    });
  }

  res.status(200).json({
    status: 'success',
    message: 'Extension request cancelled successfully',
    data: { extensionRequest }
  });
});

// The card a customer can reuse to pay for booking changes, or null when none is saved
const getMySavedCard = catchAsync(async (req, res) => {
  const customer = await Customer.findById(req.user._id);
  const card = await getSavedCard(customer);
  res.status(200).json({ status: 'success', data: { card } });
});

// Removes a card the customer chose not to save at checkout
const forgetMyCard = catchAsync(async (req, res) => {
  const customer = await Customer.findById(req.user._id);
  const { paymentMethodId } = req.params;
  const removed = await forgetCard(customer, paymentMethodId).catch((err) => {
    console.error('Could not forget card:', err.message);
    return false;
  });
  if (removed && customer.paymentMethodid === paymentMethodId) {
    customer.paymentMethodid = undefined;
    await customer.save();
  }
  res.status(200).json({ status: 'success', data: { removed } });
});

module.exports = {
  getMySavedCard,
  forgetMyCard,
  createBooking,
  updateBookingRequestStatus,
  getAllBookings,
  getExtensionBooking,
  deleteBooking,
  updateBooking,
  getBookingById,
  getBookingsWithMessagesByUser,
  getAllBookingsForVendorService,
  getAllBookingsForCustomer,
  cancelBooking,
  paymentByadmintoVendor,
  getRefundDataOfBooking,
  refundAmount,
  extendBooking,
  acceptorRejectExtension,
  cancelExtensionRequest,
  extensionsRequestForVendor,
  extensionsRequestForCustomer,
  getBookingExtensionHistory,
  checkServiceAvailability,
  getBookingServiceAddress
};
