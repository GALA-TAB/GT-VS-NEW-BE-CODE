const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const crypto = require('node:crypto');
const { PhoneNumberFormat, PhoneNumberUtil } = require('google-libphonenumber');
const User = require('../models/users/User');
const AppError = require('../utils/appError');
const catchAsync = require('../utils/catchAsync');
const { removeFields } = require('../utils/helpers');
const createLog = require('../utils/createLog');
const Email = require('../utils/email');

const phoneUtil = PhoneNumberUtil.getInstance();
const { redisClient } = require('../config/redisConfig');
const Customers = require('../models/users/Customer');
const Admins = require('../models/users/Admin');
const Vendors = require('../models/users/Vendor');
const PendingRegistration = require('../models/users/PendingRegistration');

const { roles } = require('../utils/types');
const { registerUserSchema } = require('../utils/joi/userValidation');
const {
  emailVerifySchema,
  emailOTPVerifySchema,
  LoginSchema
} = require('../utils/joi/emailValidation');
const { sendOtpVoiceCall, sendTwilioSms } = require('../utils/sendTwilioSms');
const { toE164, recordOptIn, enableSmsCategories } = require('../utils/smsConsent');
const { sendOptInConfirmation } = require('../utils/sendTransactionalSms');
const { CONSENT_LANGUAGE_VERSION } = require('../utils/smsPolicy');

const signToken = (user, expires = process.env.JWT_EXPIRES_IN) =>
  jwt.sign({ user }, process.env.JWT_SECRET, {
    expiresIn: expires
  });

const generateOTP = (length = 6, expiryTimeMin = 2) => {
  const otp = crypto.randomInt(10 ** (length - 1), 10 ** length).toString();
  const expires = Date.now() + expiryTimeMin * 60 * 1000;
  const hash = crypto
    .createHmac('sha256', process.env.OTP_SECRET)
    .update(`${otp}${expires}`)
    .digest('hex');
  console.log('otp', otp, 'hashed otp', hash, 'expires', expires);
  return { otp, hash, expires };
};

const createSendToken = (user, statusCode, res) => {
  const userWithRemovedFields = removeFields(user.toJSON(), [
    'password',
    'passwordChangedAt',
    'passwordResetToken',
    'passwordResetExpires',
    'otp',
    'otpExpiration',
    'otpVerifiedAt',
    'lastLoginAt',
    'createdAt',
    'updatedAt'
  ]);
  const token = signToken(userWithRemovedFields);

  res.status(statusCode).json({
    status: 'success',
    token,
    data: userWithRemovedFields
  });
};

const sendEmail = async (template, subject, email, data) => {
  await new Email(email, subject).send(template, subject, data);
};

const registerUser = catchAsync(async (req, res, next) => {
  console.log('[registerUser] body keys:', Object.keys(req.body));
  console.log('[registerUser] body:', JSON.stringify(req.body));
  const { error } = registerUserSchema.validate(req.body, {
    abortEarly: false
  });

  if (error) {
    const errorFields = error.details.reduce((acc, err) => {
      acc[err.context.key] = err.message.replace(/['"]/g, '');
      return acc;
    }, {});
    console.log('[registerUser] Joi validation failed:', JSON.stringify(errorFields));
    return next(new AppError('Validation failed', 400, { errorFields }));
  }

  const { email, contact, countryCode } = req.body;

  let normalizedContact;
  let regionCode;

  try {
    let number;
    if (contact && contact.startsWith('+')) {
      number = phoneUtil.parse(contact);
    } else {
      const countryDialCode = parseInt(countryCode.replace('+', ''), 10);
      regionCode = phoneUtil.getRegionCodeForCountryCode(countryDialCode);
      if (!regionCode) throw new Error('Invalid country code.');
      number = phoneUtil.parseAndKeepRawInput(contact, regionCode);
    }
    if (!phoneUtil.isValidNumber(number)) {
      throw new Error('Invalid phone number.');
    }
    normalizedContact = phoneUtil.format(number, PhoneNumberFormat.E164);
  } catch (err) {
    return next(new AppError('Validation failed', 400, { contact: err.message }));
  }

  // Only block signup if a real, already-registered account owns this email
  // or contact. Abandoned/unverified signups never reach the Users
  // collection anymore (they live in PendingRegistration until OTP
  // verification completes), so they never block a retry here.
  const existingUsers = await User.findOne({
    $or: [{ email }, { contact: normalizedContact }]
  });

  if (existingUsers && existingUsers?.status === 'Delete') {
    return next(new AppError('This account deleted by Admin. Please contact with Admin', 404));
  }

  if (existingUsers) {
    if (existingUsers.email === email) {
      return next(
        new AppError('Email already exists!', 400, {
          email: 'Email already exists!'
        })
      );
    }
    if (existingUsers.contact === normalizedContact) {
      return next(
        new AppError('Contact number already exists!', 400, {
          contact: 'Contact number already exists!'
        })
      );
    }
  }

  const validRoles = [roles.ADMIN, roles.VENDOR, roles.CUSTOMER];
  const userRole = req.body?.role?.toLowerCase();
  if (!validRoles.includes(userRole)) {
    return next(
      new AppError('Invalid role provided', 400, {
        role: 'Invalid role provided'
      })
    );
  }

  const { password } = req.body;
  if (!password || password.length < 6) {
    return next(
      new AppError('Validation failed', 400, {
        password: 'Password must be at least 6 characters long.'
      })
    );
  }

  // Hash the password up front so it is never persisted in plain text, even
  // temporarily in PendingRegistration. The base User pre-save hook detects
  // an already-hashed value and will not re-hash it when the real account is
  // finally created.
  const hashedPassword = await bcrypt.hash(password, 12);

  const pendingData = {
    ...req.body,
    contact: normalizedContact,
    role: userRole,
    password: hashedPassword
  };
  delete pendingData.confirmPassword;

  // Record consent server-side so the timestamp/IP can't be spoofed by the
  // client. Clients that predate the terms checkbox (e.g. older mobile
  // builds) simply don't send termsAccepted and get no record.
  delete pendingData.termsAccepted;
  delete pendingData.termsVersion;
  if (req.body.termsAccepted === true) {
    pendingData.termsAcceptance = {
      version: req.body.termsVersion || 'unspecified',
      acceptedAt: new Date(),
      ipAddress: req.ip || req.headers['x-forwarded-for'],
      userAgent: req.headers['user-agent']
    };
  }

  // Optional SMS consent is a separate checkbox from the Terms acceptance above. Only an explicit
  // `true` for the current consent wording counts; it is recorded once the account exists.
  delete pendingData.smsConsent;
  delete pendingData.smsConsentVersion;
  if (req.body.smsConsent === true && req.body.smsConsentVersion === CONSENT_LANGUAGE_VERSION) {
    pendingData.smsConsent = {
      languageVersion: CONSENT_LANGUAGE_VERSION,
      requestedAt: new Date(),
      ipAddress: req.ip || req.headers['x-forwarded-for'],
      userAgent: req.headers['user-agent']
    };
  }

  // Upsert by email so a user who abandons signup can simply try again with
  // the same email without hitting an "already exists" error.
  // A retry without the box checked must clear any consent left by an earlier attempt.
  const pendingUpdate = pendingData.smsConsent
    ? pendingData
    : { ...pendingData, $unset: { smsConsent: '' } };
  const pendingUser = await PendingRegistration.findOneAndUpdate({ email }, pendingUpdate, {
    upsert: true,
    new: true,
    runValidators: true,
    setDefaultsOnInsert: true
  });

  return res.status(200).json({
    status: 'success',
    message: `Verification required to finish creating the account for ${pendingUser.email}`,
    data: {
      firstName: pendingUser.firstName,
      lastName: pendingUser.lastName,
      email: pendingUser.email,
      contact: pendingUser.contact,
      countryCode: pendingUser.countryCode,
      role: pendingUser.role
    }
  });
});

// Creates the real account from a verified PendingRegistration record, then
// removes the pending record. Shared by both the email and phone signup
// verification flows below.
const finalizePendingRegistration = async (pendingUser, verifiedChannel) => {
  const UserData = pendingUser.toObject();
  const smsConsentRequest = UserData.smsConsent;
  delete UserData.smsConsent;
  delete UserData._id;
  delete UserData.OTP;
  delete UserData.otpExpiration;
  delete UserData.createdAt;
  delete UserData.updatedAt;
  delete UserData['__v'];

  if (verifiedChannel === 'email') UserData.emailVerified = true;
  if (verifiedChannel === 'contact') UserData.contactVerified = true;

  let newUser;
  if (UserData.role === roles.CUSTOMER) {
    newUser = new Customers(UserData);
  } else if (UserData.role === roles.VENDOR) {
    UserData.status = 'Active';
    newUser = new Vendors(UserData);
  } else if (UserData.role === roles.ADMIN) {
    newUser = new Admins(UserData);
  }
  await newUser.save({ validateBeforeSave: false });

  if (smsConsentRequest?.languageVersion) {
    try {
      const phoneE164 = toE164(newUser.contact);
      if (phoneE164) {
        const { consent, isNewConsentEvent } = await recordOptIn({
          userId: newUser._id,
          phoneE164,
          source: 'signup_form',
          languageVersion: smsConsentRequest.languageVersion,
          ipAddress: smsConsentRequest.ipAddress,
          userAgent: smsConsentRequest.userAgent,
          consentedAt: smsConsentRequest.requestedAt || new Date()
        });
        if (isNewConsentEvent) {
          await enableSmsCategories(newUser._id);
          await sendOptInConfirmation({ user: newUser, consent });
        }
      }
    } catch (err) {
      console.error('Signup SMS consent could not be recorded:', err?.message);
    }
  }

  createLog({
    actorId: newUser._id,
    actorModel: newUser.role === 'admin' ? 'admin' : newUser.role === 'vendor' ? 'vendor' : 'customer',
    action: 'REGISTER',
    description: `New ${newUser.role} account registered: ${newUser.email}`
  });

  await PendingRegistration.deleteOne({ _id: pendingUser._id });

  return newUser;
};

const sendSignupEmailOtp = catchAsync(async (req, res, next) => {
  const { email } = req.body;

  const { error } = emailVerifySchema.validate(req.body, {
    abortEarly: false,
    allowUnknown: true
  });

  if (error) {
    const errorFields = error.details.reduce((acc, err) => {
      acc[err.context.key] = err.message.replace(/['"]/g, '');
      return acc;
    }, {});

    return next(new AppError('Validation failed', 400, { errorFields }));
  }

  const pendingUser = await PendingRegistration.findOne({ email });
  if (!pendingUser) {
    return next(new AppError('user not found', 400, { user: 'user not found' }));
  }

  // generate otp to send it to user email
  const { otp, expires, hash } = generateOTP(6, 6); // valid for 6 minutes

  await sendEmail('emailVerify', 'Verify Your Email', email, {
    firstName: pendingUser.firstName,
    otp
  });
  console.log('Signup OTP Email sent');

  pendingUser.OTP = hash;
  pendingUser.otpExpiration = expires;
  await pendingUser.save();

  return res.status(200).json({
    status: 'success',
    message: `OTP sent to the ${email}`,
    data: { expiresIn: expires }
  });
});

const sendSignupPhoneOtp = catchAsync(async (req, res, next) => {
  const { contact } = req.body;

  if (!contact) {
    return next(
      new AppError('Validation failed', 400, {
        contact: 'Contact number is required.'
      })
    );
  }

  const pendingUser = await PendingRegistration.findOne({ contact });
  if (!pendingUser) {
    return next(new AppError('user not found', 400, { user: 'user not found' }));
  }

  const { otp, expires, hash } = generateOTP(6, 6); // valid for 6 minutes
  const response = await sendTwilioSms(contact, `Your verification code is ${otp}. `);
  console.log('Signup OTP on Contact sent', response);

  pendingUser.OTP = hash;
  pendingUser.otpExpiration = expires;
  await pendingUser.save();

  return res.status(200).json({
    status: 'success',
    message: `OTP sent to the ${contact}`,
    data: { expiresIn: expires }
  });
});

const verifySignupEmailOtp = catchAsync(async (req, res, next) => {
  const { email, otp } = req.body;

  const { error } = emailOTPVerifySchema.validate(req.body, {
    abortEarly: false
  });

  if (error) {
    const errorFields = error.details.reduce((acc, err) => {
      acc[err.context.key] = err.message.replace(/['"]/g, '');
      return acc;
    }, {});

    return next(new AppError('Validation failed', 400, { errorFields }));
  }

  const pendingUser = await PendingRegistration.findOne({ email });
  if (!pendingUser) {
    return next(new AppError('user not found', 400, { user: 'user not found' }));
  }

  // check for otp expiration
  if (pendingUser?.otpExpiration < Date.now()) {
    return next(new AppError('Invalid or expired OTP.', 400, { otp: 'Invalid or expired OTP.' }));
  }

  const newHash = crypto
    .createHmac('sha256', process.env.OTP_SECRET)
    .update(`${otp}${pendingUser?.otpExpiration}`)
    .digest('hex');

  if (pendingUser?.OTP !== newHash) {
    return next(new AppError('Invalid or expired OTP.', 400, { otp: 'Invalid or expired OTP.' }));
  }

  const newUser = await finalizePendingRegistration(pendingUser, 'email');

  const userToSend = removeFields(newUser.toObject(), [
    'password',
    'passwordChangedAt',
    'OTP',
    'otpExpiration',
    'otpVerifiedAt',
    'passwordResetToken',
    'passwordResetExpires',
    'lastLoginAt',
    'createdAt',
    'updatedAt'
  ]);

  const token = signToken(userToSend);

  res.locals.dataId = newUser._id;
  res.locals.actor = newUser;

  const isSignupVerification = !newUser.is2FAEnabled;

  return res.status(200).json({
    status: 'success',
    token: isSignupVerification ? null : token,
    redirecttologin: isSignupVerification,
    data: userToSend
  });
});

const verifySignupPhoneOtp = catchAsync(async (req, res, next) => {
  const { contact, otp } = req.body;

  if (!contact || !otp) {
    const fieldErrors = {
      contact: contact ? undefined : 'Contact number is required.',
      otp: otp ? undefined : 'OTP is required.'
    };
    return next(new AppError('Validation failed', 400, fieldErrors));
  }

  const pendingUser = await PendingRegistration.findOne({ contact });
  if (!pendingUser) {
    return next(new AppError('user not found', 400, { user: 'user not found' }));
  }

  // check for otp expiration
  if (pendingUser?.otpExpiration < Date.now()) {
    return next(new AppError('Invalid or expired OTP.', 400, { otp: 'Invalid or expired OTP.' }));
  }

  const newHash = crypto
    .createHmac('sha256', process.env.OTP_SECRET)
    .update(`${otp}${pendingUser?.otpExpiration}`)
    .digest('hex');

  if (pendingUser?.OTP !== newHash) {
    return next(new AppError('Invalid or expired OTP.', 400, { otp: 'Invalid or expired OTP.' }));
  }

  const newUser = await finalizePendingRegistration(pendingUser, 'contact');

  const userToSend = {
    _id: newUser._id,
    firstName: newUser.firstName,
    lastName: newUser.lastName,
    email: newUser.email,
    contact: newUser.contact,
    countryCode: newUser.countryCode,
    countryName: newUser.countryName,
    role: newUser.role,
    emailVerified: newUser.emailVerified,
    contactVerified: newUser.contactVerified,
    subscription: newUser.subscription,
    provider: newUser.provider,
    profileCompleted: newUser.profileCompleted,
    isVerified: newUser.isVerified,
    fullName: newUser.fullName
  };

  const token = signToken(userToSend);

  res.locals.dataId = newUser._id;
  res.locals.actor = newUser;

  const isSignupVerification = !newUser.is2FAEnabled;

  return res.status(200).json({
    status: 'success',
    token: isSignupVerification ? null : token,
    redirecttologin: isSignupVerification,
    data: userToSend
  });
});

const resendOtp = catchAsync(async (req, res, next) => {
  const { email } = req.body;

  const { error } = emailVerifySchema.validate(req.body, {
    abortEarly: false
  });

  if (error) {
    const errorFields = error.details.reduce((acc, err) => {
      acc[err.context.key] = err.message.replace(/['"]/g, '');
      return acc;
    }, {});

    return next(new AppError('Validation failed', 400, { errorFields }));
  }

  const userData = await User.findOne({ email });
  if (!userData) {
    return next(new AppError('user not found', 400, { auth: 'User not found' }));
  }

  // generate otp to send it to user email
  const { otp, expires, hash } = generateOTP(6, 6); // valid for 6 minutes
  // here we will send the otp to user email in order to get the user email verified

  await sendEmail('emailVerify', 'Verify Your Email', email, {
    firstName: userData.firstName,
    otp
  });
  console.log('OTP Email Resent');

  // saving the hashed OTP in DB
  userData.OTP = hash;
  userData.otpExpiration = expires;
  await userData.save({ validateBeforeSave: false });
  res.locals.dataId = userData._id;
  res.locals.actor = userData;
  return res.status(200).json({
    status: 'success',
    message: `OTP resent to the ${email}`,
    data: { expiresIn: expires }
  });
});

const verifyotp = catchAsync(async (req, res, next) => {
  const { email, otp } = req.body;

  const { error } = emailOTPVerifySchema.validate(req.body, {
    abortEarly: false
  });

  if (error) {
    const errorFields = error.details.reduce((acc, err) => {
      acc[err.context.key] = err.message.replace(/['"]/g, '');
      return acc;
    }, {});

    return next(new AppError('Validation failed', 400, { errorFields }));
  }

  const userData = await User.findOne({ email }).populate({ path: 'templateId' }).select('+password');
  if (!userData) {
    return next(new AppError('user not found', 400), {
      user: 'user not found'
    });
  }

  // check for otp expiration
  if (userData?.otpExpiration < Date.now()) {
    return next(new AppError('Invalid or expired OTP.', 400, { otp: 'Invalid or expired OTP.' }));
  }

  const newHash = crypto
    .createHmac('sha256', process.env.OTP_SECRET)
    .update(`${otp}${userData?.otpExpiration}`)
    .digest('hex');

  // const hashedOTP = crypto.createHash("sha256").update(otp).digest("hex");

  // Validate OTP
  console.log('newHash', newHash);
  console.log('userData?.otp', userData?.OTP);
  if (userData?.OTP !== newHash) {
    return next(new AppError('Invalid or expired OTP.', 400, { otp: 'Invalid or expired OTP.' }));
  }

  userData.emailVerified = true;
  userData.OTP = '';
  userData.otpExpiration = '';
  userData.otpVerifiedAt = Date.now();
  userData.lastLoginAt = Date.now();

  // Remove sensitive fields but keep the original Mongoose document
  const userToSend = removeFields(userData.toObject(), [
    'password',
    'passwordChangedAt',
    'OTP',
    'otpExpiration',
    'otpVerifiedAt',
    'passwordResetToken',
    'passwordResetExpires',
    'lastLoginAt',
    'createdAt',
    'updatedAt'
  ]);

  // Save the original Mongoose document
  await userData.save({ validateBeforeSave: false });

  // Generate token
  const token = signToken(userToSend);

  res.locals.dataId = userData._id;
  res.locals.actor = userData;

  const isSignupVerification = !userData.is2FAEnabled;

  return res.status(200).json({
    status: 'success',
    token: isSignupVerification ? null : token,
    redirecttologin: isSignupVerification,
    data: userToSend
  });
});

const verifyPhoneotp = catchAsync(async (req, res, next) => {
  const { contact, otp } = req.body;

  if (!contact || !otp) {
    const fieldErrors = {
      contact: contact ? undefined : 'Contact number is required.',
      otp: otp ? undefined : 'OTP is required.'
    };
    return next(new AppError('Validation failed', 400, fieldErrors));
  }

  const userData = await User.findOne({ contact });
  if (!userData) {
    return next(new AppError('user not found', 400, { user: 'user not found' }));
  }

  // check for otp expiration
  if (userData?.otpExpiration < Date.now()) {
    return next(new AppError('Invalid or expired OTP.', 400, { otp: 'Invalid or expired OTP.' }));
  }

  const newHash = crypto
    .createHmac('sha256', process.env.OTP_SECRET)
    .update(`${otp}${userData?.otpExpiration}`)
    .digest('hex');

  // Validate OTP
  console.log('newHash Phone', newHash);
  console.log('userData?.otp Phone', userData?.OTP);
  if (userData?.OTP !== newHash) {
    return next(new AppError('Invalid or expired OTP.', 400, { otp: 'Invalid or expired OTP.' }));
  }

  userData.contactVerified = true;
  userData.OTP = '';
  userData.otpExpiration = '';
  userData.otpVerifiedAt = Date.now();
  await userData.save({ validateBeforeSave: false });

  const userToSend = {
    _id: userData._id,
    firstName: userData.firstName,
    lastName: userData.lastName,
    email: userData.email,
    contact: userData.contact,
    countryCode: userData.countryCode,
    countryName: userData.countryName,
    role: userData.role,
    emailVerified: userData.emailVerified,
    contactVerified: userData.contactVerified,
    subscription: userData.subscription,
    provider: userData.provider,
    profileCompleted: userData.profileCompleted,
    isVerified: userData.isVerified,
    fullName: userData.fullName
  };

  const token = signToken(userToSend);
  res.locals.dataId = userData._id;
  res.locals.actor = userData;

  const isSignupVerification = !userData.is2FAEnabled;

  return res.status(200).json({
    status: 'success',
    token: isSignupVerification ? null : token,
    redirecttologin: isSignupVerification,
    data: userToSend
  });
});

const sendEmailVerification = catchAsync(async (req, res, next) => {
  const { email } = req.body;

  const { error } = emailVerifySchema.validate(req.body, {
    abortEarly: false,
    allowUnknown: true
  });

  if (error) {
    const errorFields = error.details.reduce((acc, err) => {
      acc[err.context.key] = err.message.replace(/['"]/g, '');
      return acc;
    }, {});

    return next(new AppError('Validation failed', 400, { errorFields }));
  }

  // if (!email) {
  //   const fieldErrors = {
  //     email: email ? undefined : "Email is required.",
  //   };
  //   return next(new AppError("Validation failed", 400, fieldErrors));
  // }

  const userData = await User.findOne({ email });
  if (!userData) {
    return next(new AppError('user not found', 400, { user: 'user not found' }));
  }

  // generate otp to send it to user email
  const { otp, expires, hash } = generateOTP(6, 6); // valid for 6 minutes
  // here we will send the otp to user email in order to get the user email verified

  await sendEmail('emailVerify', 'Verify Your Email', email, {
    firstName: userData.firstName,
    otp
  });
  console.log('OTP Email sent');

  // saving the hashed OTP in DB
  userData.OTP = hash;
  userData.otpExpiration = expires;
  await userData.save({ validateBeforeSave: false });
  res.locals.dataId = userData._id;
  res.locals.actor = userData;

  return res.status(200).json({
    status: 'success',
    message: `OTP sent to the ${email}`,
    data: { expiresIn: expires }
  });
});

const sendPhoneVerification = catchAsync(async (req, res, next) => {
  const { contact } = req.body;

  if (!contact) {
    return next(
      new AppError('Validation failed', 400, {
        contact: 'Contact number is required.'
      })
    );
  }
  // we will find the user with that contact that he used to register
  const userData = await User.findOne({ contact });
  if (!userData) {
    return next(new AppError('user not found', 400, { user: 'user not found' }));
  }
  const { otp, expires, hash } = generateOTP(6, 6);
  // generate otp to send it to user phone number
  const response = await sendTwilioSms(contact, `Your verification code is ${otp}. `);

  console.log('OTP on Contact Resent', response);

  // saving the hashed OTP in DB
  userData.OTP = hash;
  userData.otpExpiration = expires;
  await userData.save({ validateBeforeSave: false });
  res.locals.dataId = userData._id;
  res.locals.actor = userData;
  return res.status(200).json({
    status: 'success',
    message: `OTP sent to the ${contact}`,
    data: { expiresIn: expires }
  });
});

const resendOtpNumber = catchAsync(async (req, res, next) => {
  const { contact } = req.body;

  if (!contact) {
    return next(
      new AppError('Validation failed', 400, {
        contact: 'Contact number is required.'
      })
    );
  }
  // we will find the user with THAT CONTACT that he used to register
  const userData = await User.findOne({ contact });
  if (!userData) {
    return next(new AppError('user not found', 400, { user: 'user not found' }));
  }

  // generate otp to send it to user phone number
  const { otp, expires, hash } = generateOTP(6, 6); // valid for 6 minutes

  // here we will send the otp to user phone
  const response = await sendTwilioSms(contact, `Your verification code is ${otp}. `);

  console.log('OTP on Contact Resent', response);

  // saving the hashed OTP in DB
  userData.OTP = hash;
  userData.otpExpiration = expires;
  await userData.save({ validateBeforeSave: false });

  res.locals.dataId = userData._id;
  res.locals.actor = userData;
  return res.status(200).json({
    status: 'success',
    message: `OTP Resent to the ${contact}`,
    data: { expiresIn: expires }
  });
});

const loginUser = catchAsync(async (req, res, next) => {
  const { email, password } = req.body;
  const normalizedEmail = String(email || '').trim().toLowerCase();

  const { error } = LoginSchema.validate(req.body, {
    abortEarly: false
  });

  if (error) {
    const errorFields = error.details.reduce((acc, err) => {
      acc[err.context.key] = err.message.replace(/['"]/g, '');
      return acc;
    }, {});

    return next(new AppError('Validation failed', 400, { errorFields }));
  }

  // Set Redis key for login attempts with user ID or identifier as the key
  // const loginAttemptsKey = `loginAttempts:${email}`;
  // const MAX_ATTEMPTS = 8;
  // const BLOCK_DURATION = 24 * 60 * 60; // 24 hours in seconds

  // Check login attempts count in Redis
  // const attempts = await redisClient.get(loginAttemptsKey);
  // if (attempts >= MAX_ATTEMPTS) {
  //   return next(
  //     new AppError(
  //       "Too many login attempts. Please try again after 24 hours.",
  //       429
  //     )
  //   );
  // }

  const user = await User.findOne({ email: normalizedEmail })
    .populate({ path: 'templateId' })
    .select('+password');

  if (!user) {
    const fieldErrors = {
      password: 'Invalid Credentials'
    };
    return next(new AppError('Invalid credentials', 401, fieldErrors));
  }

  if (user?.status === 'Pending') {
    return next(
      new AppError('This account is under review by Admin. Please contact with Admin', 404)
    );
  }
  if (user?.status === 'Rejected') {
    return next(new AppError('This account is rejected by Admin. Please contact with Admin', 404));
  }
  if (user && user?.status === 'Delete') {
    return next(new AppError('This account deleted by Admin. Please contact with Admin', 404));
  }

  if (user && (user?.status === 'Suspend' || user?.status === 'Inactive')) {
    return next(new AppError('This account Suspend by Admin. Please contact with Admin', 401));
  }

  if (!user.password) {
    const fieldErrors = {
      password: 'This account uses social login. Please login using Google/Facebook'
    };
    return next(
      new AppError(
        'This account uses social login. Please login using Google/Facebook',
        401,
        fieldErrors
      )
    );
  }

  // validate the password
  if (user) {
    const isPasswordCorrect = await user.comparePasswords(password, user.password);
    if (!isPasswordCorrect) {
      const fieldErrors = {
        password: 'Invalid Credentials'
      };
      return next(new AppError('Invalid credentials', 401, fieldErrors));
    }
  }

  if (user.is2FAEnabled === true) {
    user.emailVerified = false; // Reset email verification status for 2FA
    const { otp, expires, hash } = generateOTP(6, 6); // valid for 6 minutes
    // here we will send the otp to user email in order to get the user email verified

    await sendEmail('emailVerify', 'Verify Your Email', email, {
      firstName: user?.firstName,
      otp
    });
    console.log('OTP Email sent');

    // saving the hashed OTP in DB
    user.OTP = hash;
    user.otpExpiration = expires;
    console.log('user before saving for 2FA login', user);
    await user.save({ validateBeforeSave: false });
    return res.status(200).json({
      status: 'success',
      message: '2FA is enabled. Please verify your identity.',
      data: {
        userId: user._id,
        email: user.email,
        is2FAEnabled: user.is2FAEnabled
      }
    });
  }
  // look if a user has email verified
  if (!user.emailVerified && user.is2FAEnabled === false) {
    user.emailVerified = false; // Reset email verification status for 2FA
    const { otp, expires, hash } = generateOTP(6, 6); // valid for 6 minutes
    // here we will send the otp to user email in order to get the user email verified

    await sendEmail('emailVerify', 'Verify Your Email', email, {
      firstName: user?.firstName,
      otp
    });
    console.log('OTP Email sent');

    // saving the hashed OTP in DB
    user.OTP = hash;
    user.otpExpiration = expires;
    await user.save({ validateBeforeSave: false });
    return res.status(200).json({
      status: 'success',
      message: 'Please verify your email to proceed.',
      data: {
        userId: user._id,
        email: user.email,
        is2FAEnabled: true
      }
    });
  }

  user.lastLoginAt = Date.now();

  // Remove sensitive fields but keep the original Mongoose document
  const userData = removeFields(user.toObject(), [
    'password',
    'passwordChangedAt',
    'OTP',
    'otpExpiration',
    'otpVerifiedAt',
    'passwordResetToken',
    'passwordResetExpires',
    'lastLoginAt',
    'createdAt',
    'updatedAt'
  ]);
  console.log('userData after removing fields', user);

  // Save the original Mongoose document (if needed)
  await user.save({ validateBeforeSave: false });

  // Activity log — fire-and-forget, never blocks response
  createLog({
    actorId: user._id,
    actorModel: user.role === 'admin' ? 'admin' : user.role === 'vendor' ? 'vendor' : 'customer',
    action: 'LOGIN',
    description: `Logged in successfully (${user.email})`,
    ipAddress: req.ip || req.headers['x-forwarded-for'],
  });

  // Generate token
  const token = signToken(userData);

  res.locals.dataId = user._id;
  res.locals.actor = user;
  return res.status(200).json({
    status: 'success',
    token,
    data: userData
  });
});

const googleCallback = catchAsync(async (req, res) => {
  console.log('in google callback', req.query);

  const isLinking = req.query.state === 'linking';
  let token = '';

  if (!req.user) {
    const error = encodeURIComponent('Authentication failed. Please try again.');
    return res.redirect(`${process.env.FRONTEND_URL}/login-error?error=${error}`);
  }

  if (!isLinking) {
    token = signToken(req.user); // e.g., JWT
  }

  const userToSend = removeFields(req.user.toJSON(), [
    'password',
    'passwordChangedAt',
    'passwordResetToken',
    'passwordResetExpires',
    'OTP',
    'otpExpiration',
    'otpVerifiedAt',
    'permissions'
  ]);

  const redirectUrl = new URL(`${process.env.FRONTEND_URL}/login-success`);
  redirectUrl.searchParams.set('token', token);
  redirectUrl.searchParams.set('user', encodeURIComponent(JSON.stringify(userToSend)));

  return res.redirect(redirectUrl.toString());
});

const facebookCallback = catchAsync(async (req, res) => {
  console.log('in google callback', req.query);

  // if the state is linking, we will create token
  const isLinking = req.query.state === 'linking';

  let token = '';

  if (!isLinking) {
    // create and send a token to frontend also
    token = signToken(req.user);
  }

  const userToSend = removeFields(req.user.toJSON(), [
    'password',
    'passwordChangedAt',
    'passwordResetToken',
    'passwordResetExpires',
    'OTP',
    'otpExpiration',
    'otpVerifiedAt',
    'permissions'
  ]);

  const redirectUrl = new URL(`${process.env.FRONTEND_URL}/login-success`);
  redirectUrl.searchParams.set('token', token);
  redirectUrl.searchParams.set('user', encodeURIComponent(JSON.stringify(userToSend)));

  return res.redirect(redirectUrl.toString());
});

const forgotPassword = catchAsync(async (req, res, next) => {
  const { email } = req.body;

  // Validate email
  const { error } = emailVerifySchema.validate(req.body, { abortEarly: false });
  if (error) {
    const errorFields = error.details.reduce((acc, err) => {
      acc[err.context.key] = err.message.replace(/['"]/g, '');
      return acc;
    }, {});
    return next(new AppError('Validation failed', 400, { errorFields }));
  }
  // Find user
  const user = await User.findOne({ email });
  if (!user) {
    return next(new AppError('User not found', 404, { user: 'user not found' }));
  }

  if (user && user?.status === 'Delete') {
    return next(new AppError('This account deleted by Admin. Please contact with Admin', 404));
  }

  if ((user && user?.status === 'Suspend') || user?.status === 'Inactive') {
    return next(new AppError('This account Suspend by Admin. Please contact with Admin', 401));
  }

  // const resetToken = jwt.sign({ userId: user._id }, process.env.JWT_SECRET, {
  //   expiresIn: "6m",
  // });

  // console.log("\nresetToken:", resetToken);

  const resetToken = user.createPasswordResetToken();
  await user.save({ validateBeforeSave: false });

  // Optionally store in Redis if needed
  // await redisClient.setEx(`resetPassword:${user._id}`, 10 * 60, resetToken);

  // Generate reset URL with token
  const origin = req.get('origin') || process.env.FRONTEND_URL;

  // Ensure correct reset URL based on request origin
  const resetURL = `${origin}/auth/reset-password?token=${resetToken}`;

  // const resetURL = `${req.protocol}://${req.get('host')}/reset-password?token=${resetToken}`;

  console.log('Reset URL:', resetURL);

  // Send password reset email
  try {
    await sendEmail('forgotEmail', 'Reset Your Password', email, {
      firstName: user.firstName,
      resetURL
    });

    // // save the passwordResetToken and passwordResetExpires in DB
    // user.passwordResetToken = resetToken;
    // // user.passwordResetExpires = Date.now() + 10 * 60 * 1000;
    // await user.save({ validateBeforeSave: false });
    res.locals.dataId = user._id;
    res.locals.actor = user;

    return res.status(200).json({
      status: 'success',
      message: 'Password reset link sent successfully!'
    });
  } catch (err) {
    console.log(err);
    user.passwordResetToken = undefined;
    user.passwordResetExpires = undefined;
    await user.save({ validateBeforeSave: false });

    return next(new AppError('There was an error sending the email. Try again later!'), 500);
  }
});

const verifyForgetOtp = catchAsync(async (req, res, next) => {
  const { email, otp } = req.body;

  if (!email || !otp) {
    const fieldErrors = {
      email: email ? undefined : 'Email is required.',
      otp: otp ? undefined : 'OTP is required.'
    };
    return next(new AppError('Validation failed', 400, fieldErrors));
  }

  // Retrieve temporary password reset data from Redis
  const tempData = await redisClient.get(`forgotPassword:${email}`);
  if (!tempData) {
    const fieldErrors = {
      otp: 'OTP expired or invalid. Please request again.'
    };
    return next(new AppError('Validation failed', 400, fieldErrors));
  }

  const { passwordResetToken, passwordResetExpires } = JSON.parse(tempData);

  // Hash the provided OTP and compare with the stored token
  const hashedOTP = crypto.createHash('sha256').update(otp).digest('hex');
  if (hashedOTP !== passwordResetToken || Date.now() > passwordResetExpires) {
    const fieldErrors = { otp: 'Invalid or expired OTP.' };
    return next(new AppError('Validation failed', 400, fieldErrors));
  }

  // Find the user in the database
  const user = await User.findOne({ email }).populate({ path: 'templateId' }).select('+password');
  if (!user) {
    return next(new AppError('User not found', 404, { user: 'user not found.' }));
  }

  // Generate a short-lived JWT token for password reset
  const token = signToken(user, '3m');

  user.otpVerifiedAt = Date.now();
  user.passwordResetToken = undefined;
  user.passwordResetExpires = undefined;

  // Save the updated user document
  await user.save({ validateBeforeSave: false });
  const userData = removeFields(user.toObject(), [
    'password',
    'passwordChangedAt',
    'OTP',
    'otpExpiration',
    'otpVerifiedAt',
    'passwordResetToken',
    'passwordResetExpires',
    'lastLoginAt',
    'createdAt',
    'updatedAt'
  ]);

  // Clear OTP data from Redis as it’s no longer needed
  await redisClient.del(`forgotPassword:${email}`);
  res.locals.dataId = user._id;
  res.locals.actor = user;

  return res.status(200).json({
    status: 'success',
    token,
    data: userData,
    message: 'OTP Verified successfully!'
  });
});

const resetPassword = catchAsync(async (req, res, next) => {
  const { password, token } = req.body;
  // let decoded;

  if (!password || !token) {
    const fieldErrors = {
      password: password ? undefined : 'Password is required.',
      token: token ? undefined : 'Token is required.'
    };
    return next(new AppError('Validation failed', 400, fieldErrors));
  }

  const hashedToken = crypto.createHash('sha256').update(token).digest('hex');

  console.log('hashedToken', hashedToken);

  const user = await User.findOne({
    passwordResetToken: hashedToken,
    passwordResetExpires: { $gt: Date.now() }
  }).select('+password');

  if (!user) {
    return next(new AppError('Invalid request.', 404, { user: 'user not found' }));
  }

  if (user && user?.status === 'Delete') {
    return next(new AppError('This account deleted by Admin. Please contact with Admin', 404));
  }

  if ((user && user?.status === 'Suspend') || user?.status === 'Inactive') {
    return next(new AppError('This account Suspend by Admin. Please contact with Admin', 401));
  }
  if (await user.comparePasswords(password, user.password)) {
    const fieldErrors = {
      password: 'Your new password must be different from the current one.'
    };
    return next(new AppError('Validation failed', 400, fieldErrors));
  }

  user.password = password;
  user.passwordChangedAt = Date.now();
  user.passwordResetToken = undefined;
  user.passwordResetExpires = undefined;
  user.emailVerified = true;

  await user.save({ validateBeforeSave: false });
  res.locals.dataId = user._id;
  res.locals.actor = user;
  return createSendToken(user, 200, res);
});

const updatePassword = catchAsync(async (req, res, next) => {
  const { password, oldPassword } = req.body;
  const { user } = req;
  if (!password || !oldPassword) {
    const fieldErrors = {
      password: password ? undefined : 'Password is required.',
      oldPassword: oldPassword ? undefined : 'Old Password is required.'
    };
    return next(new AppError('Validation failed', 400, fieldErrors));
  }

  if (!user) {
    return next(new AppError('user not found', 404, { user: 'user not found' }));
  }

  // check if the old password is equal to stored password(correct old password)
  if (!(await user.comparePasswords(oldPassword, user.password))) {
    const fieldErrors = {
      password: 'Provided old password is incorrect'
    };
    return next(new AppError('Validation failed', 400, fieldErrors));
  }
  // new password must not be equal to old password
  if (await user.comparePasswords(password, user.password)) {
    const fieldErrors = {
      password: 'Your new password must be different from the current one.'
    };
    return next(new AppError('Validation failed', 400, fieldErrors));
  }

  user.password = password;
  user.passwordChangedAt = Date.now();
  user.passwordResetToken = undefined;

  await user.save({ validateBeforeSave: false });

  return res.status(200).json({
    status: 'success',
    data: { email: user.email },
    message: 'Password updated Successfully'
  });
});

const createFirstPassword = catchAsync(async (req, res, next) => {
  const { password } = req.body;

  if (!password) {
    const fieldErrors = {
      password: password ? undefined : 'Password is required.'
    };
    return next(new AppError('Validation failed', 400, fieldErrors));
  }

  const user = await User.findOne({
    _id: req?.user?._id
  }).select('+password');

  if (!user) {
    return next(new AppError('user not found', 404, { user: 'user not found' }));
  }

  user.password = password;
  user.passwordChangedAt = Date.now();
  if (!user.providers.includes('local')) {
    user.providers.push('local');
  }
  res.locals.dataId = user._id;
  res.locals.actor = req.user;
  await user.save({ validateBeforeSave: false });

  return res.status(200).json({
    status: 'success',
    data: { email: user.email },
    message: 'Password created Successfully'
  });
});

const delinkGoogle = catchAsync(async (req, res, next) => {
  const user = await User.findById(req.user._id);
  if (!user) {
    return next(new AppError('User not found', 404, { user: 'user not found' }));
  }

  if (!user.providers.includes('google')) {
    return next(
      new AppError('Google account is not linked', 400, {
        google: 'Google account is not linked'
      })
    );
  }

  // Prevent delinking if it's the only login method
  if (user.providers.length === 1) {
    return next(
      new AppError(
        "Cannot remove Google as it's the only login method. Add another login method first.",
        400
      )
    );
  }

  // Remove Google from providers and clear googleId
  user.providers = user.providers.filter((provider) => provider !== 'google');
  user.googleId = undefined;

  await user.save();

  return res.status(200).json({
    success: true,
    message: 'Google account successfully delinked.'
  });
});

const delinkFacebook = catchAsync(async (req, res, next) => {
  const user = await User.findById(req.user._id);
  if (!user) {
    return next(new AppError('User not found', 404, { user: 'user not found' }));
  }

  if (!user.providers.includes('facebook')) {
    return next(
      new AppError('Facebook account is not linked', 400, {
        facebook: 'facebook account is not linked'
      })
    );
  }

  // Prevent delinking if it's the only login method
  if (user.providers.length === 1) {
    return next(
      new AppError(
        "Cannot remove Facebook as it's the only login method. Add another login method first.",
        400
      )
    );
  }

  // Remove Facebook from providers and clear facebookId
  user.providers = user.providers.filter((provider) => provider !== 'facebook');
  user.googleId = undefined;

  await user.save();

  return res.status(200).json({
    success: true,
    message: 'Facebook account successfully delinked.'
  });
});

module.exports = {
  registerUser,
  loginUser,
  googleCallback,
  facebookCallback,
  verifyotp,
  verifyPhoneotp,
  sendEmailVerification,
  sendPhoneVerification,
  sendSignupEmailOtp,
  sendSignupPhoneOtp,
  verifySignupEmailOtp,
  verifySignupPhoneOtp,
  forgotPassword,
  verifyForgetOtp,
  resetPassword,
  createFirstPassword,
  delinkGoogle,
  delinkFacebook,
  resendOtp,
  resendOtpNumber,
  sendEmail,
  updatePassword,
  generateOTP
};
