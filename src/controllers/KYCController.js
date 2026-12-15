const catchAsync = require('../utils/catchAsync');
const KYCDocument = require('../models/KYCDocument');
const DiditVerification = require('../models/DiditVerification');
const BusinessCertificate = require('../models/BusinessCertificate');
const TaxForum = require('../models/TaxForum');
const CustomerLicenseVerification = require('../models/CustomerLicenseVerification');
const AppError = require('../utils/appError');
const {
  createDiditSession,
  verifyDiditWebhook,
  normalizeDiditStatus,
  summarizeDiditDecision,
  extractDiditMediaUrls,
  downloadDiditMedia
} = require('../utils/didit');
const { isCustomerVerified } = require('../utils/customerVerification');
const { uploadFileToS3, hasAwsCredentials } = require('../middlewares/aws-v3');
const Vendor = require('../models/users/Vendor');
const User = require('../models/users/User');
const sendNotification = require('../utils/storeNotification');

// Re-hosts Didit's document/selfie images the moment a webhook delivers a
// terminal decision — the only point their presigned URLs are guaranteed
// to still be valid — so admins can keep viewing them after Didit's URL
// expires. Skips silently (no AWS configured, download failed, ...): a
// missing image here just means that one image won't show up for admin,
// not that the whole webhook should fail.
const persistDiditMedia = async (decision) => {
  if (!hasAwsCredentials()) return {};

  const { frontImageUrl, backImageUrl, selfieImageUrl } = extractDiditMediaUrls(decision);
  const sources = { front: frontImageUrl, back: backImageUrl, selfie: selfieImageUrl };

  const uploaded = await Promise.all(
    Object.entries(sources).map(async ([label, url]) => {
      const media = await downloadDiditMedia(url);
      if (!media) return [label, null];
      const ext = media.contentType.includes('png') ? 'png' : 'jpg';
      const key = `didit/${label}_${Date.now()}_${Math.random().toString(36).slice(2)}.${ext}`;
      const fileUrl = await uploadFileToS3(media.buffer, key, media.contentType).catch(() => null);
      return [label, fileUrl];
    })
  );

  return uploaded.reduce((result, [label, url]) => {
    if (url) result[label] = url;
    return result;
  }, {});
};

// Helper: check if all 3 doc types are approved and auto-verify vendor
const checkAndAutoVerifyVendor = async (vendorId) => {
  const [identity, cert, ein] = await Promise.all([
    DiditVerification.findOne({ userId: vendorId }),
    BusinessCertificate.findOne({ vendorId, isDeleted: false }),
    TaxForum.findOne({ vendorId, isDeleted: false })
  ]);
  const allApproved = identity?.status === 'Approved' && cert?.status === 'approved' && ein?.status === 'approved';
  if (allApproved) {
    await Vendor.findByIdAndUpdate(vendorId, { isVerified: true });
    await sendNotification({
      userId: vendorId,
      title: 'Verification Complete',
      message: 'Congratulations! All your documents have been verified. Your account is now fully verified.',
      type: 'alert'
    });
  } else {
    await Vendor.findByIdAndUpdate(vendorId, { isVerified: false });
  }
};

// Callbacks are restricted to our own app/site so a webhook replay or a
// crafted request body can't redirect a user's browser somewhere else.
const isAllowedDiditCallback = (callback) => {
  if (!callback || typeof callback !== 'string') return false;
  const allowed = (process.env.DIDIT_ALLOWED_CALLBACKS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  return allowed.some((prefix) => callback.startsWith(prefix));
};

// Starts (or resumes) a hosted Didit identity-verification session for the
// signed-in user. Available to any role — identity verification is optional
// for customers and required as part of vendor onboarding.
const startDiditSession = catchAsync(async (req, res, next) => {
  const userId = req.user._id;
  const callback = req.body?.callback || `${process.env.FRONTEND_URL}/account/verification`;

  if (!isAllowedDiditCallback(callback)) {
    return next(new AppError('Callback URL is not allowed', 400, { callback: 'Callback URL is not allowed' }));
  }

  const session = await createDiditSession({ userId, callback });

  await DiditVerification.findOneAndUpdate(
    { userId },
    {
      userId,
      sessionId: session.session_id,
      sessionToken: session.session_token,
      workflowId: session.workflow_id,
      status: session.status || 'Not Started'
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );

  return res.status(200).json({
    success: true,
    url: session.url,
    sessionId: session.session_id,
    status: session.status
  });
});

// Current Didit verification status for the signed-in user.
const getDiditStatus = catchAsync(async (req, res) => {
  const userId = req.user._id;
  const record = await DiditVerification.findOne({ userId });
  if (!record) {
    return res.status(200).json({ success: true, data: null });
  }
  return res.status(200).json({
    success: true,
    data: {
      status: record.status,
      normalizedStatus: normalizeDiditStatus(record.status),
      sessionId: record.sessionId,
      updatedAt: record.updatedAt
    }
  });
});

// Second step of a customer's (non-vendor) identity verification: a driver's
// license submission, only accepted once Didit has already approved them.
// Auto-approved on submission — no pending/rejected state, no admin review.
const submitDriverLicense = catchAsync(async (req, res, next) => {
  const userId = req.user._id;
  const { frontImageUrl, backImageUrl, acknowledged } = req.body || {};

  if (!frontImageUrl || !backImageUrl) {
    return next(new AppError("Front and back images of the driver's license are required", 400));
  }
  if (acknowledged !== true) {
    return next(new AppError('You must acknowledge the statement before submitting', 400));
  }

  const identity = await DiditVerification.findOne({ userId });
  if (identity?.status !== 'Approved') {
    return next(new AppError('Complete identity verification with Didit before submitting your license', 400));
  }

  const license = await CustomerLicenseVerification.findOneAndUpdate(
    { userId },
    { userId, frontImageUrl, backImageUrl, acknowledgedAt: new Date() },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );

  return res.status(200).json({ success: true, data: license });
});

// Combined status for the customer verification flow: Didit's result,
// whether the driver's license step is done, and whether the two together
// mean this customer is Verified.
const getCustomerVerificationStatus = catchAsync(async (req, res) => {
  const userId = req.user._id;
  const [identity, license] = await Promise.all([
    DiditVerification.findOne({ userId }),
    CustomerLicenseVerification.findOne({ userId })
  ]);

  return res.status(200).json({
    success: true,
    data: {
      didit: identity
        ? { status: identity.status, normalizedStatus: normalizeDiditStatus(identity.status) }
        : null,
      driverLicense: license ? { submitted: true, acknowledgedAt: license.acknowledgedAt } : { submitted: false },
      isVerified: isCustomerVerified({ diditStatus: identity?.status, hasLicense: !!license })
    }
  });
});

const DIDIT_STATUS_NOTIFICATION_MESSAGES = {
  Approved: 'Your identity has been verified.',
  Declined: 'Your identity verification was declined.',
  'In Review': 'Your identity verification is under manual review.'
};

// Receives Didit's `status.updated` webhook. Authenticated purely by the
// HMAC signature (never a user session), so this route sits outside
// requireAuth and takes the raw request body (see configMiddlewares.js).
const handleDiditWebhook = catchAsync(async (req, res) => {
  const signature = req.get('X-Signature');
  const previousSignature = req.get('X-Signature-Previous');
  const timestamp = req.get('X-Timestamp');
  const rawBody = Buffer.isBuffer(req.body) ? req.body : null;

  const isValid = verifyDiditWebhook({ rawBody, signature, previousSignature, timestamp });
  if (!isValid) {
    return res.status(401).json({ success: false, message: 'Invalid signature' });
  }

  let payload;
  try {
    payload = JSON.parse(rawBody.toString('utf8'));
  } catch (error) {
    return res.status(400).json({ success: false, message: 'Invalid JSON payload' });
  }

  const { event_id: eventId, session_id: sessionId, status, vendor_data: vendorId, decision } = payload;

  // No user to apply this to, or an event for a session we've since replaced
  // with a newer one for the same user — acknowledge and drop it.
  if (!vendorId) {
    return res.status(200).json({ success: true });
  }

  const existing = await DiditVerification.findOne({ userId: vendorId });
  if (existing?.lastEventId === eventId) {
    return res.status(200).json({ success: true }); // duplicate delivery
  }
  if (existing?.sessionId && sessionId && existing.sessionId !== sessionId) {
    return res.status(200).json({ success: true }); // event for a stale session
  }

  const media = decision ? await persistDiditMedia(decision).catch(() => ({})) : {};

  await DiditVerification.findOneAndUpdate(
    { userId: vendorId },
    {
      userId: vendorId,
      sessionId,
      status,
      ...(decision !== undefined ? { decision } : {}),
      ...(media.front ? { frontImageUrl: media.front } : {}),
      ...(media.back ? { backImageUrl: media.back } : {}),
      ...(media.selfie ? { selfieImageUrl: media.selfie } : {}),
      lastEventId: eventId,
      lastWebhookAt: new Date()
    },
    { upsert: true, new: true }
  );

  const kycCompleted = status === 'Approved';
  await User.findByIdAndUpdate(vendorId, { kycCompleted }).catch(() => {});

  const vendor = await Vendor.findById(vendorId).catch(() => null);
  if (vendor) {
    await Vendor.findByIdAndUpdate(vendorId, { kycStatus: normalizeDiditStatus(status) ?? 'pending' }).catch(() => {});
    await checkAndAutoVerifyVendor(vendorId).catch(() => {});
  }

  if (status === 'Approved' || status === 'Declined' || status === 'In Review') {
    await sendNotification({
      userId: vendorId,
      title: 'Identity Verification Update',
      message: DIDIT_STATUS_NOTIFICATION_MESSAGES[status],
      type: 'alert'
    }).catch(() => {});

    // Admin was only ever told about business certificates/EIN letters;
    // Didit's result landed silently since its webhook is the only place
    // that learns about it. Surface it the same way those other documents
    // notify the Vendor Management tab.
    if (vendor) {
      const admin = await User.findOne({ role: 'admin' }).catch(() => null);
      if (admin) {
        const vendorName = `${vendor.firstName || ''} ${vendor.lastName || ''}`.trim() || 'A vendor';
        await sendNotification({
          userId: admin._id,
          title: 'Identity Verification Update',
          message: `${vendorName}'s Didit identity verification is now ${status}.`,
          type: 'alert',
          fortype: 'new_venue',
          permission: 'vendorManagement',
          linkUrl: `/admin-dashboard/Verified-Documents-Details?vendorId=${vendorId}`
        }).catch(() => {});
      }
    }
  }

  return res.status(200).json({ success: true });
});

const getallvendor = catchAsync(async (req, res) => {
  const page = req.query.page * 1 || 1;
  const limit = req.query.limit * 1 || 10;
  const skip = (page - 1) * limit;
  const search = req.query.search?.trim() || '';

  const searchRegex = new RegExp(search, 'i');

  const matchStage = {
    "user.role": "vendor"
  };

  // Date range filter
  const { startDate, endDate } = req.query;
  if (startDate || endDate) {
    matchStage.createdAt = {};
    if (startDate) matchStage.createdAt.$gte = new Date(startDate);
    if (endDate) {
      const end = new Date(endDate);
      end.setHours(23, 59, 59, 999);
      matchStage.createdAt.$lte = end;
    }
  }

  if (search) {
    matchStage.$or = [
      { "user.fullName": searchRegex }, // search on the virtual fullName
      { "user.email": searchRegex },
      { "user.companyName": searchRegex },
      { "user.contact": searchRegex },
      { "user.country": searchRegex }
    ];
  }

  const basePipeline = [
    {
      $lookup: {
        from: "users",
        localField: "userId",
        foreignField: "_id",
        as: "user"
      }
    },
    { $unwind: "$user" },
    {
      $addFields: {
        "user.fullName": {
          $concat: [
            { $ifNull: ["$user.firstName", ""] },
            " ",
            { $ifNull: ["$user.lastName", ""] }
          ]
        }
      }
    },
    { $match: matchStage },
    {
      $project: {
        sessionToken: 1,
        documentType: 1,
        frontImageUrl: 1,
        backImageUrl: 1,
        selfieImageUrl: 1,
        status: 1,
        rejectionReason: 1,
        country: 1,
        uploadedAt: 1,
        user: {
          _id: 1,
          firstName: 1,
          lastName: 1,
          fullName: 1,
          email: 1,
          status: 1,
          address: 1,
          city: 1,
          country: 1,
          contactVerified: 1,
          emailVerified: 1,
          role: 1,
          profilePicture: 1,
          emergencyCountryCode: 1,
          officeCountryCode: 1,
          countryCode: 1,
          companyName: 1,
          contact: 1,
          emergencyContact: 1,
          officeContact: 1
        }
      }
    }
  ];

  const sortOrder = req.query.sortOrder === 'desc' ? -1 : 1;

  const vendorKYCDocuments = await KYCDocument.aggregate([
    ...basePipeline,
    { $sort: { uploadedAt: sortOrder } },
    { $skip: skip },
    { $limit: limit }
  ]);

  const totalVendorKYCDocuments = await KYCDocument.aggregate([
    ...basePipeline,
    { $count: "total" }
  ]);

  const total = totalVendorKYCDocuments[0]?.total ?? 0;
  const totalPages = Math.ceil(total / limit);

  return res.status(200).json({
    status: 'success',
    data: vendorKYCDocuments,
    totalVendorKYCDocuments: total,
    totalPages,
    currentPage: page
  });
});


const getVendorVerificationStatus = catchAsync(async (req, res, next) => {
  const userId = req.user._id;

  const [identity, businessCert, taxForum] = await Promise.all([
    DiditVerification.findOne({ userId }).select('status updatedAt'),
    BusinessCertificate.findOne({ vendorId: userId, isDeleted: false }).select('status documentUrl rejectionNote createdAt approvedBy approvedAt'),
    TaxForum.findOne({ vendorId: userId, isDeleted: false }).select('status taxDocument rejectionNote createdAt approvedBy approvedAt')
  ]);

  return res.status(200).json({
    status: 'success',
    data: {
      // Identification now comes from Didit's hosted flow: there are no
      // uploaded images to review, just the status Didit's webhook reported.
      identification: identity ? {
        status: normalizeDiditStatus(identity.status),
        diditStatus: identity.status,
        uploadedAt: identity.updatedAt
      } : null,
      businessCertificate: businessCert ? {
        status: businessCert.status,
        documentUrl: businessCert.documentUrl,
        rejectionNote: businessCert.rejectionNote,
        createdAt: businessCert.createdAt
      } : null,
      einConfirmation: taxForum ? {
        status: taxForum.status,
        taxDocument: taxForum.taxDocument,
        rejectionNote: taxForum.rejectionNote,
        createdAt: taxForum.createdAt
      } : null
    }
  });
});

// Admin endpoint: get all documents for a specific vendor
const getVendorAllDocuments = catchAsync(async (req, res, next) => {
  const { vendorId } = req.params;

  const [identity, businessCert, taxForum, vendor] = await Promise.all([
    DiditVerification.findOne({ userId: vendorId }),
    BusinessCertificate.findOne({ vendorId, isDeleted: false }).populate('approvedBy', 'firstName lastName email'),
    TaxForum.findOne({ vendorId, isDeleted: false }).populate('approvedBy', 'firstName lastName email'),
    Vendor.findById(vendorId).select('firstName lastName email contact profilePicture isVerified kycStatus businessCertificateStatus textForumStatus')
  ]);

  if (!vendor) {
    return next(new AppError('Vendor not found', 404));
  }

  return res.status(200).json({
    status: 'success',
    data: {
      vendor,
      // Read-only: Didit's hosted flow decides this automatically, there is
      // nothing left for an admin to approve or reject here. `decision`
      // carries the full submission (extracted PII, AML hits); the images
      // are our own re-hosted copies, not Didit's (expired by now) URLs.
      identification: identity ? {
        status: normalizeDiditStatus(identity.status),
        diditStatus: identity.status,
        sessionId: identity.sessionId,
        createdAt: identity.createdAt,
        updatedAt: identity.updatedAt,
        lastWebhookAt: identity.lastWebhookAt,
        decision: summarizeDiditDecision(identity.decision),
        frontImageUrl: identity.frontImageUrl || null,
        backImageUrl: identity.backImageUrl || null,
        selfieImageUrl: identity.selfieImageUrl || null
      } : null,
      businessCertificate: businessCert || null,
      einConfirmation: taxForum || null
    }
  });
});

// Admin endpoint: every document a specific customer (never a vendor) has
// submitted — the Didit identity result plus the driver's license step,
// mirroring getVendorAllDocuments above for the customer-only flow.
const getCustomerDocuments = catchAsync(async (req, res, next) => {
  const { userId } = req.params;

  const [identity, license, user] = await Promise.all([
    DiditVerification.findOne({ userId }),
    CustomerLicenseVerification.findOne({ userId }),
    User.findOne({ _id: userId, role: 'customer' }).select('firstName lastName email contact profilePicture')
  ]);

  if (!user) {
    return next(new AppError('Customer not found', 404));
  }

  return res.status(200).json({
    status: 'success',
    data: {
      user,
      identification: identity ? {
        status: normalizeDiditStatus(identity.status),
        diditStatus: identity.status,
        sessionId: identity.sessionId,
        createdAt: identity.createdAt,
        updatedAt: identity.updatedAt,
        lastWebhookAt: identity.lastWebhookAt,
        decision: summarizeDiditDecision(identity.decision),
        frontImageUrl: identity.frontImageUrl || null,
        backImageUrl: identity.backImageUrl || null,
        selfieImageUrl: identity.selfieImageUrl || null
      } : null,
      driverLicense: license
        ? {
            frontImageUrl: license.frontImageUrl,
            backImageUrl: license.backImageUrl,
            acknowledgedAt: license.acknowledgedAt,
            createdAt: license.createdAt
          }
        : null,
      isVerified: isCustomerVerified({ diditStatus: identity?.status, hasLicense: !!license })
    }
  });
});

// Admin endpoint: every vendor who has submitted at least one verification
// document (identification via Didit, business certificate, or EIN letter),
// for the "Verified Documents" review tab. Identification is read-only here
// since Didit's hosted flow decides it automatically.
const getVerifiedDocumentsList = catchAsync(async (req, res) => {
  const page = parseInt(req.query.page, 10) || 1;
  const limit = parseInt(req.query.limit, 10) || 10;
  const search = req.query.search?.trim() || '';

  const dateRange = {};
  if (req.query.startDate) dateRange.$gte = new Date(req.query.startDate);
  if (req.query.endDate) {
    const end = new Date(req.query.endDate);
    end.setHours(23, 59, 59, 999);
    dateRange.$lte = end;
  }
  const withDateFilter = (match) => (Object.keys(dateRange).length ? { ...match, createdAt: dateRange } : match);

  const [identities, bizCerts, taxForums] = await Promise.all([
    DiditVerification.find(withDateFilter({})).select('userId status createdAt').lean(),
    BusinessCertificate.find(withDateFilter({ isDeleted: false })).select('vendorId status createdAt').lean(),
    TaxForum.find(withDateFilter({ isDeleted: false })).select('vendorId status createdAt').lean()
  ]);

  // vendorId -> { identification, businessCertificate, einConfirmation, earliestDate }
  const byVendor = {};
  const entryFor = (vendorId) => {
    const key = vendorId.toString();
    if (!byVendor[key]) {
      byVendor[key] = { vendorId: key, identification: null, businessCertificate: null, einConfirmation: null, earliestDate: null };
    }
    return byVendor[key];
  };
  const trackEarliestDate = (entry, date) => {
    if (date && (!entry.earliestDate || date < entry.earliestDate)) entry.earliestDate = date;
  };

  identities.forEach((doc) => {
    const entry = entryFor(doc.userId);
    entry.identification = { status: normalizeDiditStatus(doc.status), diditStatus: doc.status };
    trackEarliestDate(entry, doc.createdAt);
  });
  bizCerts.forEach((doc) => {
    const entry = entryFor(doc.vendorId);
    entry.businessCertificate = { status: doc.status };
    trackEarliestDate(entry, doc.createdAt);
  });
  taxForums.forEach((doc) => {
    const entry = entryFor(doc.vendorId);
    entry.einConfirmation = { status: doc.status };
    trackEarliestDate(entry, doc.createdAt);
  });

  const vendorIds = Object.keys(byVendor);
  const vendors = await Vendor.find({ _id: { $in: vendorIds } })
    .select('firstName lastName email contact profilePicture')
    .lean();
  const vendorById = vendors.reduce((acc, vendor) => {
    acc[vendor._id.toString()] = vendor;
    return acc;
  }, {});

  let results = Object.values(byVendor)
    .map((entry) => ({ ...entry, user: vendorById[entry.vendorId] || null }))
    .filter((entry) => entry.user);

  if (search) {
    const query = search.toLowerCase();
    results = results.filter((entry) => {
      const name = `${entry.user.firstName || ''} ${entry.user.lastName || ''}`.toLowerCase();
      const email = (entry.user.email || '').toLowerCase();
      return name.includes(query) || email.includes(query);
    });
  }

  results.sort((a, b) => new Date(b.earliestDate) - new Date(a.earliestDate));

  const total = results.length;
  const paginated = results.slice((page - 1) * limit, page * limit);

  return res.status(200).json({
    status: 'success',
    data: paginated,
    totalVendorKYCDocuments: total,
    totalPages: Math.ceil(total / limit),
    currentPage: page
  });
});

// Admin endpoint: every customer (never vendors) who has an identity
// verification record and/or a driver's license submission — a separate,
// customer-only view from getVerifiedDocumentsList above, which is
// vendor-only. Driver's license images are our own upload URLs (not
// Didit's presigned ones), so they're safe to return and link directly.
const getCustomerVerifiedDocumentsList = catchAsync(async (req, res) => {
  const page = parseInt(req.query.page, 10) || 1;
  const limit = parseInt(req.query.limit, 10) || 10;
  const search = req.query.search?.trim() || '';

  const dateRange = {};
  if (req.query.startDate) dateRange.$gte = new Date(req.query.startDate);
  if (req.query.endDate) {
    const end = new Date(req.query.endDate);
    end.setHours(23, 59, 59, 999);
    dateRange.$lte = end;
  }
  const withDateFilter = (match) => (Object.keys(dateRange).length ? { ...match, createdAt: dateRange } : match);

  const [identities, licenses] = await Promise.all([
    DiditVerification.find(withDateFilter({}))
      .select('userId status sessionId decision createdAt updatedAt lastWebhookAt frontImageUrl backImageUrl selfieImageUrl')
      .lean(),
    CustomerLicenseVerification.find(withDateFilter({})).select('userId frontImageUrl backImageUrl acknowledgedAt createdAt').lean()
  ]);

  // userId -> { identification, driverLicense, earliestDate }
  const byUser = {};
  const entryFor = (userId) => {
    const key = userId.toString();
    if (!byUser[key]) {
      byUser[key] = { userId: key, identification: null, driverLicense: null, earliestDate: null };
    }
    return byUser[key];
  };
  const trackEarliestDate = (entry, date) => {
    if (date && (!entry.earliestDate || date < entry.earliestDate)) entry.earliestDate = date;
  };

  identities.forEach((doc) => {
    const entry = entryFor(doc.userId);
    // Mirrors getVendorAllDocuments's identification shape (session id,
    // timestamps, the per-feature decision breakdown, and the re-hosted
    // document/selfie images) so the admin customer view can show the same
    // Didit detail the vendor one does, instead of just the bare
    // approved/rejected status.
    entry.identification = {
      status: normalizeDiditStatus(doc.status),
      diditStatus: doc.status,
      sessionId: doc.sessionId,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
      lastWebhookAt: doc.lastWebhookAt,
      decision: summarizeDiditDecision(doc.decision),
      frontImageUrl: doc.frontImageUrl || null,
      backImageUrl: doc.backImageUrl || null,
      selfieImageUrl: doc.selfieImageUrl || null
    };
    trackEarliestDate(entry, doc.createdAt);
  });
  licenses.forEach((doc) => {
    const entry = entryFor(doc.userId);
    entry.driverLicense = {
      submitted: true,
      frontImageUrl: doc.frontImageUrl,
      backImageUrl: doc.backImageUrl,
      acknowledgedAt: doc.acknowledgedAt
    };
    trackEarliestDate(entry, doc.createdAt);
  });

  const userIds = Object.keys(byUser);
  // role: 'customer' is what actually excludes vendors (and admins) from
  // this list, since DiditVerification is shared across every role.
  const users = await User.find({ _id: { $in: userIds }, role: 'customer' })
    .select('firstName lastName email profilePicture')
    .lean();
  const userById = users.reduce((acc, user) => {
    acc[user._id.toString()] = user;
    return acc;
  }, {});

  let results = Object.values(byUser)
    .map((entry) => ({
      ...entry,
      user: userById[entry.userId] || null,
      isVerified: isCustomerVerified({ diditStatus: entry.identification?.diditStatus, hasLicense: !!entry.driverLicense })
    }))
    .filter((entry) => entry.user);

  if (search) {
    const query = search.toLowerCase();
    results = results.filter((entry) => {
      const name = `${entry.user.firstName || ''} ${entry.user.lastName || ''}`.toLowerCase();
      const email = (entry.user.email || '').toLowerCase();
      return name.includes(query) || email.includes(query);
    });
  }

  results.sort((a, b) => new Date(b.earliestDate) - new Date(a.earliestDate));

  const total = results.length;
  const paginated = results.slice((page - 1) * limit, page * limit);

  return res.status(200).json({
    status: 'success',
    data: paginated,
    total,
    totalPages: Math.ceil(total / limit),
    currentPage: page
  });
});

// Admin endpoint: get all vendors with any pending document (for New Requests tab)
const getPendingDocumentRequests = catchAsync(async (req, res, next) => {
  const page = parseInt(req.query.page) || 1;
  const limit = parseInt(req.query.limit) || 10;
  const search = req.query.search || '';

  // Identification is no longer here: Didit's hosted flow decides it
  // automatically, so only Business Certificate and EIN Confirmation still
  // need a manual admin review.
  const [pendingBizCert, pendingTax] = await Promise.all([
    BusinessCertificate.find({ status: 'pending', isDeleted: false })
      .populate('vendorId', 'firstName lastName email contact profilePicture')
      .select('vendorId status createdAt')
      .lean(),
    TaxForum.find({ status: 'pending', isDeleted: false })
      .populate('vendorId', 'firstName lastName email contact profilePicture')
      .select('vendorId status createdAt')
      .lean()
  ]);

  // Build a map: vendorId -> { vendor, pendingDocs[], earliestDate }
  const vendorMap = {};

  const addToMap = (docs, docType, vendorField, dateField) => {
    for (const doc of docs) {
      const vendor = doc[vendorField];
      if (!vendor) continue;
      const vid = vendor._id.toString();
      if (!vendorMap[vid]) {
        vendorMap[vid] = { vendor, pendingDocs: [], earliestDate: null };
      }
      vendorMap[vid].pendingDocs.push(docType);
      const docDate = doc[dateField] || doc.createdAt;
      if (!vendorMap[vid].earliestDate || docDate < vendorMap[vid].earliestDate) {
        vendorMap[vid].earliestDate = docDate;
      }
    }
  };

  addToMap(pendingBizCert, 'Business Certificate', 'vendorId', 'createdAt');
  addToMap(pendingTax, 'EIN Confirmation', 'vendorId', 'createdAt');

  // Convert to array and sort oldest first
  let results = Object.values(vendorMap).sort(
    (a, b) => new Date(a.earliestDate) - new Date(b.earliestDate)
  );

  // Apply search filter
  if (search) {
    const s = search.toLowerCase();
    results = results.filter((r) => {
      const name = `${r.vendor.firstName || ''} ${r.vendor.lastName || ''}`.toLowerCase();
      const email = (r.vendor.email || '').toLowerCase();
      return name.includes(s) || email.includes(s);
    });
  }

  const total = results.length;
  const paginated = results.slice((page - 1) * limit, page * limit);

  return res.status(200).json({
    status: 'success',
    data: paginated,
    total,
    page,
    limit
  });
});

module.exports = {
  getallvendor,
  getVendorVerificationStatus,
  getVendorAllDocuments,
  checkAndAutoVerifyVendor,
  getPendingDocumentRequests,
  getVerifiedDocumentsList,
  getCustomerVerifiedDocumentsList,
  getCustomerDocuments,
  startDiditSession,
  getDiditStatus,
  submitDriverLicense,
  getCustomerVerificationStatus,
  handleDiditWebhook
};


