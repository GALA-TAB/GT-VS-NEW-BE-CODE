const cors = require('cors');
const express = require('express');
const path = require('path');
const logger = require('morgan');
require('dotenv').config();
const rateLimit = require('express-rate-limit');
const helmet = require('helmet');
const mongoSanitize = require('express-mongo-sanitize');
const xss = require('xss-clean');
const hpp = require('hpp');
const cookieParser = require('cookie-parser');
const compression = require('compression');
const qs = require('qs');
// const autoDeleteOldPendingBookings = require('../jobs/autoDeleteOldPendingBookings');
// const updateBookingStatus = require('../jobs/updateBookingStatus');

module.exports = (app) => {
  // Allow all origins for now - tighten this later
  const corsOptions = {
    origin: true, // Allow all origins
    credentials: true,
    optionsSuccessStatus: 200,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'x-tab']
  };
  
  app.use(cors(corsOptions));
  app.options('*', cors(corsOptions));
  app.use(helmet({ contentSecurityPolicy: false }));
  app.use(cookieParser());
  app.use(xss());
  app.use(compression());
  app.use('/public', express.static(path.join(__dirname, '../public')));
  
  // Raw body parser for file uploads (PUT requests with binary data)
  app.use('/api/upload/chunk', express.raw({ type: '*/*', limit: '100mb' }));

  // Raw body parser for the Didit webhook: signature verification needs the
  // exact bytes Didit signed, before JSON re-encoding.
  app.use('/api/kycRoute/didit/webhook', express.raw({ type: '*/*' }));

  // SNS delivers inbound SMS notifications as text/plain JSON whose signature covers the exact bytes.
  app.use('/api/sms/inbound', express.text({ type: '*/*', limit: '256kb' }));

  // JSON parser for regular API requests
  app.use(express.json({ limit: '50mb' }));
  app.use(express.urlencoded({ limit: '50mb', extended: true }));
  app.set('query parser', (str) => qs.parse(str));
  if (process.env.NODE_ENV === 'development') {
    app.use(logger('dev'));
  }

  app.use(mongoSanitize());
  const limiter = rateLimit({
    max: 90000,
    windowMs: 15 * 60 * 1000, // 15 minutes
    message: 'Too many requests from this IP, please try again in 15 mintues!'
  });
  app.use('/api', limiter);
  // app.use(
  //   hpp({
  //     whitelist: []
  //   })
  // );
  // Test middleware
  app.use((req, res, next) => {
    req.requestTime = new Date().toISOString();
    next();
  });
};
