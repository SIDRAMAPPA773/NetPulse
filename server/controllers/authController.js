const User = require('../models/User');
const jwt = require('jsonwebtoken');
const crypto = require('node:crypto');
const googleAuth = require('../services/googleAuth');

const generateToken = (id) => {
  return jwt.sign({ id }, process.env.JWT_SECRET, {
    expiresIn: '30d',
  });
};

const loginUser = async (req, res) => {
  try {
    const { email, password } = req.body;
    if (typeof email !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ message: 'Email and password are required' });
    }
    const user = await User.findOne({ email: email.trim().toLowerCase() });

    if (user && (await user.matchPassword(password))) {
      res.json({
        _id: user._id,
        name: user.name,
        email: user.email,
        role: user.role,
        accessRequestStatus: user.accessRequestStatus || 'none',
        token: generateToken(user._id),
      });
    } else {
      res.status(401).json({ message: 'Invalid email or password' });
    }
  } catch (error) {
    res.status(500).json({ message: 'Server error' });
  }
};

const registerUser = async (req, res) => {
  try {
    const { name, email, password } = req.body;
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 120 ||
        typeof email !== 'string' || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
        typeof password !== 'string' || password.length < 12) {
      return res.status(400).json({ message: 'Provide a name, valid email, and password with at least 12 characters' });
    }
    const normalizedEmail = email.trim().toLowerCase();
    const userExists = await User.findOne({ email: normalizedEmail });

    if (userExists) {
      res.status(400).json({ message: 'User already exists' });
      return;
    }

    const user = await User.create({
      name: name.trim(),
      email: normalizedEmail,
      password,
      role: 'viewer',
    });

    if (user) {
      res.status(201).json({
        _id: user._id,
        name: user.name,
        email: user.email,
        role: user.role,
        accessRequestStatus: user.accessRequestStatus || 'none',
        token: generateToken(user._id),
      });
    } else {
      res.status(400).json({ message: 'Invalid user data' });
    }
  } catch (error) {
    res.status(500).json({ message: 'Server error' });
  }
};

const googleLoginUser = async (req, res) => {
  const { credential } = req.body || {};
  if (!process.env.GOOGLE_CLIENT_ID) {
    return res.status(503).json({ message: 'Google sign-in is not configured' });
  }
  if (typeof credential !== 'string' || credential.length === 0 || credential.length > 8192) {
    return res.status(400).json({ message: 'A valid Google credential is required' });
  }

  let profile;
  try {
    profile = await googleAuth.verifyGoogleCredential(credential);
  } catch {
    return res.status(401).json({ message: 'Google sign-in could not verify your account' });
  }

  if (typeof profile?.sub !== 'string' || !profile.sub ||
      typeof profile.email !== 'string' || profile.email.length > 254 ||
      profile.email_verified !== true ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(profile.email)) {
    return res.status(401).json({ message: 'Google sign-in requires a verified email address' });
  }

  try {
    const email = profile.email.trim().toLowerCase();
    let user = await User.findOne({ email });

    if (user?.googleId && user.googleId !== profile.sub) {
      return res.status(409).json({ message: 'This email is already linked to another Google account' });
    }

    if (user) {
      if (!user.googleId) {
        user.googleId = profile.sub;
        await user.save();
      }
    } else {
      const name = (typeof profile.name === 'string' && profile.name.trim())
        ? profile.name.trim().slice(0, 120)
        : email.split('@')[0].slice(0, 120);
      user = await User.create({
        name,
        email,
        googleId: profile.sub,
        password: crypto.randomBytes(32).toString('hex'),
        role: 'viewer',
      });
    }

    return res.json({
      _id: user._id,
      name: user.name,
      email: user.email,
      role: user.role,
      accessRequestStatus: user.accessRequestStatus || 'none',
      token: generateToken(user._id),
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({ message: 'This Google account is already linked to another user' });
    }
    console.error('Google sign-in failed:', error);
    return res.status(500).json({ message: 'Unable to sign in with Google' });
  }
};

const getUserProfile = async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    if (user) {
      res.json({
        _id: user._id,
        name: user.name,
        email: user.email,
        role: user.role,
        accessRequestStatus: user.accessRequestStatus || 'none',
      });
    } else {
      res.status(404).json({ message: 'User not found' });
    }
  } catch (error) {
    res.status(500).json({ message: 'Server error' });
  }
};

module.exports = { loginUser, registerUser, googleLoginUser, getUserProfile };
