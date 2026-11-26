const express = require('express');
const { loginUser, registerUser, googleLoginUser, getUserProfile } = require('../controllers/authController');
const { protect } = require('../middleware/auth');

const router = express.Router();

router.post('/login', loginUser);
router.post('/register', registerUser);
router.post('/google', googleLoginUser);
router.get('/profile', protect, getUserProfile);

module.exports = router;
