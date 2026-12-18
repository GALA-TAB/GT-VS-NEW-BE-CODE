const express = require('express');
const {
   createEventType,
    getAllEventTypes,
    deleteEventType,
    updateEventType,
    getNamesforDropdown,
    regenerateEventTypeIcon,
    approveEventTypeIcon,
    rejectEventTypeIcon,
    setEventTypeIcon
} = require('../controllers/eventTypeController');
const requireAuth = require('../middlewares/requireAuth');
const optionalAuth = require('../middlewares/optionalAuth');
const restrictTo = require('../middlewares/restrictTo');
const logActionMiddleware = require('../middlewares/logActionMiddleware');


const router = express.Router();

router
  .route('/')
  .post(requireAuth, restrictTo(["admin"]), logActionMiddleware("create Event Type", "EventType"), createEventType).get(optionalAuth, getAllEventTypes)
router.route('/dropdown/names').get(getNamesforDropdown);

// Icon routes must come before '/:id'
router.post('/:id/icon/regenerate', requireAuth, restrictTo(["admin"]), logActionMiddleware("regenerate Event Type icon", "EventType"), regenerateEventTypeIcon);
router.post('/:id/icon/approve', requireAuth, restrictTo(["admin"]), logActionMiddleware("approve Event Type icon", "EventType"), approveEventTypeIcon);
router.post('/:id/icon/reject', requireAuth, restrictTo(["admin"]), logActionMiddleware("reject Event Type icon", "EventType"), rejectEventTypeIcon);
router.patch('/:id/icon', requireAuth, restrictTo(["admin"]), logActionMiddleware("set Event Type icon", "EventType"), setEventTypeIcon);

router.route('/:id')
  .get(requireAuth, restrictTo(["admin"]), getAllEventTypes)
  .delete(requireAuth, restrictTo(["admin"]),logActionMiddleware("delete Event Type","EventType"), deleteEventType).patch(requireAuth, restrictTo(["admin"]),logActionMiddleware("update Event Type","EventType"),updateEventType);

module.exports = router;
