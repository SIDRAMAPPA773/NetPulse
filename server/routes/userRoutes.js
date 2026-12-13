const express = require('express');
const {
  requestAdminAccess,
  listAdminAccessRequests,
  reviewAdminAccessRequest,
} = require('../controllers/userController');
const { protect, admin } = require('../middleware/auth');

const router = express.Router();

router.post('/access-request', protect, requestAdminAccess);
router.get('/access-requests', protect, admin, listAdminAccessRequests);
router.post('/access-requests/:id/review', protect, admin, reviewAdminAccessRequest);

module.exports = router;
