const EventType = require('../models/EventType');
const APIFeatures = require('../utils/apiFeatures');
const AppError = require('../utils/appError');
const catchAsync = require('../utils/catchAsync');
const { eventTypeSchema, eventTypeIconSchema } = require('../utils/joi/eventTypeValidation');
const joiError = require('../utils/joiError');
const { generateEventTypeIcon } = require('../utils/eventTypeIcon');

// Generates an icon and stores it as the pending icon. Returns the updated document,
// or null when generation is disabled/unavailable or the event type no longer exists.
const generatePendingIcon = async (id, name) => {
  const url = await generateEventTypeIcon(name, id);
  if (!url) return null;
  return EventType.findByIdAndUpdate(
    id,
    { pendingIconUrl: url, iconStatus: 'pending' },
    { new: true }
  );
};

const createEventType = catchAsync(async (req, res, next) => {
  // Validate request body

  const { error } = eventTypeSchema.validate(req.body);
  if (error) return next(new AppError(joiError(error), 400));

  const hasManualIcon = Boolean(req.body.iconUrl);
  const newEventType = await EventType.create({
    ...req.body,
    ...(hasManualIcon && { iconStatus: 'approved' })
  });
  res.locals.dataId = newEventType._id; // For logging

  if (!hasManualIcon) {
    // Fire and forget: the admin reviews the result later via the icon endpoints
    generatePendingIcon(newEventType._id, newEventType.name).catch((err) => {
      console.error('[eventTypeIcon] generation failed for', newEventType._id, err.response?.data?.error?.message || err.message);
    });
  }

  res.status(201).json({
    status: 'success',
    data: {
      eventType: newEventType
    }
  });
});

// Get All Event Types
const getAllEventTypes = catchAsync(async (req, res) => {
    const { page = 1, limit = 10, search = '' } = req.query;
    const isAdmin = req.user?.role === 'admin';
    const skip = (page - 1) * limit;

    // Build match stage for search
    const matchStage = {};
    if (search) {
        matchStage.$or = [
            { name: { $regex: search, $options: 'i' } },
        ];
    }


    const pipeline = [
        { $match: matchStage },
        { $sort: { createdAt: -1 } },
        // Pending icons are only for admin review; never expose them publicly
        ...(isAdmin ? [] : [{ $project: { pendingIconUrl: 0, iconStatus: 0 } }]),
        {
            $facet: {
                data: [
                    { $skip: parseInt(skip) },
                    { $limit: parseInt(limit) }
                ],
                totalCount: [
                    { $count: "count" }
                ]
            }
        }
    ];

    const result = await EventType.aggregate(pipeline);
    const eventTypes = result[0].data;
    const totalResults = result[0].totalCount[0]?.count || 0;

    res.status(200).json({
        status: 'success',
        results: eventTypes.length,
        totalResults,
        currentPage: parseInt(page),
        totalPages: Math.ceil(totalResults / limit),
        data: {
            eventTypes
        }
    });
});
const deleteEventType = catchAsync(async (req, res, next) => {
    const { id } = req.params;
    const eventType = await EventType.findByIdAndDelete(id);
    if (!eventType) return next(new AppError('No event type found with that ID', 404));

    res.status(204).json({
        status: 'success',
        data: null
    });
});
const updateEventType = catchAsync(async (req, res, next) => {
    const { id } = req.params;
    const { error } = eventTypeSchema.validate(req.body);
    if (error) return next(new AppError(joiError(error), 400));

    const update = req.body.iconUrl
        ? { ...req.body, pendingIconUrl: '', iconStatus: 'approved' }
        : req.body;

    const eventType = await EventType.findByIdAndUpdate(id, update, {
        new: true,
        runValidators: true
    });
    if (!eventType) return next(new AppError('No event type found with that ID', 404));

    res.status(200).json({
        status: 'success',
        data: {
            eventType
        }
    });
});
const getNamesforDropdown = catchAsync(async (req, res, next) => {
    // Only the approved iconUrl is selected; pendingIconUrl must never be exposed here
    const eventTypes = await EventType.find().select('name iconUrl');
    res.status(200).json({
        status: 'success',
        data: {
            eventTypes
        }
    });
});

const sendEventType = (res, eventType) =>
    res.status(200).json({ status: 'success', data: { eventType } });

const regenerateEventTypeIcon = catchAsync(async (req, res, next) => {
    const eventType = await EventType.findById(req.params.id);
    if (!eventType) return next(new AppError('No event type found with that ID', 404));
    res.locals.dataId = eventType._id;

    let updated;
    try {
        updated = await generatePendingIcon(eventType._id, eventType.name);
    } catch (err) {
        // Upstream detail is only returned to admins (this route is admin-only)
        const reason = err.response?.data?.error?.message || err.message;
        console.error('[eventTypeIcon] regeneration failed for', eventType._id, reason);
        return next(new AppError(`Icon generation failed: ${reason}`, 502));
    }
    if (!updated) {
        return next(new AppError('Icon generation is not configured on the server (IMAGE_GEN_API_KEY is missing).', 503));
    }

    return sendEventType(res, updated);
});

const approveEventTypeIcon = catchAsync(async (req, res, next) => {
    const eventType = await EventType.findById(req.params.id);
    if (!eventType) return next(new AppError('No event type found with that ID', 404));
    if (!eventType.pendingIconUrl) return next(new AppError('There is no pending icon to approve', 400));
    res.locals.dataId = eventType._id;

    eventType.iconUrl = eventType.pendingIconUrl;
    eventType.pendingIconUrl = '';
    eventType.iconStatus = 'approved';
    await eventType.save();

    return sendEventType(res, eventType);
});

const rejectEventTypeIcon = catchAsync(async (req, res, next) => {
    const eventType = await EventType.findById(req.params.id);
    if (!eventType) return next(new AppError('No event type found with that ID', 404));
    if (!eventType.pendingIconUrl) return next(new AppError('There is no pending icon to reject', 400));
    res.locals.dataId = eventType._id;

    eventType.pendingIconUrl = '';
    eventType.iconStatus = eventType.iconUrl ? 'approved' : 'none';
    await eventType.save();

    return sendEventType(res, eventType);
});

const setEventTypeIcon = catchAsync(async (req, res, next) => {
    const { error } = eventTypeIconSchema.validate(req.body);
    if (error) return next(new AppError(error.details[0].message.replace(/['"]/g, ''), 400, joiError(error)));

    const eventType = await EventType.findByIdAndUpdate(
        req.params.id,
        { iconUrl: req.body.iconUrl, pendingIconUrl: '', iconStatus: 'approved' },
        { new: true, runValidators: true }
    );
    if (!eventType) return next(new AppError('No event type found with that ID', 404));
    res.locals.dataId = eventType._id;

    return sendEventType(res, eventType);
});

module.exports = {
    createEventType,
    getAllEventTypes,
    deleteEventType,
    updateEventType,
    getNamesforDropdown,
    regenerateEventTypeIcon,
    approveEventTypeIcon,
    rejectEventTypeIcon,
    setEventTypeIcon
};

   
