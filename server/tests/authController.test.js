const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const User = require('../models/User');
const googleAuth = require('../services/googleAuth');
const { registerUser, googleLoginUser } = require('../controllers/authController');

function makeResponse() {
  return {
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

function restoreAfterTest(t, originals) {
  t.after(() => {
    User.findOne = originals.findOne;
    User.create = originals.create;
    googleAuth.verifyGoogleCredential = originals.verifyGoogleCredential;
    if (originals.googleClientId === undefined) delete process.env.GOOGLE_CLIENT_ID;
    else process.env.GOOGLE_CLIENT_ID = originals.googleClientId;
    if (originals.jwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originals.jwtSecret;
  });
}

function getOriginals() {
  return {
    findOne: User.findOne,
    create: User.create,
    verifyGoogleCredential: googleAuth.verifyGoogleCredential,
    googleClientId: process.env.GOOGLE_CLIENT_ID,
    jwtSecret: process.env.JWT_SECRET,
  };
}

test('public registration creates viewer accounts and returns a session', async (t) => {
  const originals = getOriginals();
  restoreAfterTest(t, originals);
  process.env.JWT_SECRET = 'test-secret-with-more-than-thirty-two-characters';

  let created;
  User.findOne = async () => null;
  User.create = async (data) => {
    created = { ...data, _id: new mongoose.Types.ObjectId() };
    return created;
  };

  const response = makeResponse();
  await registerUser({
    body: { name: ' New User ', email: 'NEW@EXAMPLE.COM', password: 'a-long-password-123' },
  }, response);

  assert.equal(response.statusCode, 201);
  assert.equal(created.name, 'New User');
  assert.equal(created.email, 'new@example.com');
  assert.equal(created.role, 'viewer');
  assert.ok(response.body.token);
  assert.equal(response.body.role, 'viewer');
});

test('Google sign-in creates a viewer account from a verified credential', async (t) => {
  const originals = getOriginals();
  restoreAfterTest(t, originals);
  process.env.JWT_SECRET = 'test-secret-with-more-than-thirty-two-characters';
  process.env.GOOGLE_CLIENT_ID = 'test-google-client-id';

  let created;
  googleAuth.verifyGoogleCredential = async (credential) => {
    assert.equal(credential, 'verified-google-token');
    return {
      sub: 'google-subject-123',
      email: 'NEW@EXAMPLE.COM',
      email_verified: true,
      name: 'Google User',
    };
  };
  User.findOne = async () => null;
  User.create = async (data) => {
    created = { ...data, _id: new mongoose.Types.ObjectId() };
    return created;
  };

  const response = makeResponse();
  await googleLoginUser({ body: { credential: 'verified-google-token' } }, response);

  assert.equal(response.statusCode, undefined);
  assert.equal(created.name, 'Google User');
  assert.equal(created.email, 'new@example.com');
  assert.equal(created.googleId, 'google-subject-123');
  assert.equal(created.role, 'viewer');
  assert.equal(created.password.length, 64);
  assert.ok(response.body.token);
});

test('Google sign-in links a matching verified email without changing its role', async (t) => {
  const originals = getOriginals();
  restoreAfterTest(t, originals);
  process.env.JWT_SECRET = 'test-secret-with-more-than-thirty-two-characters';
  process.env.GOOGLE_CLIENT_ID = 'test-google-client-id';

  const existingUser = {
    _id: new mongoose.Types.ObjectId(),
    name: 'Existing Admin',
    email: 'admin@example.com',
    role: 'admin',
    save: async () => {},
  };
  googleAuth.verifyGoogleCredential = async () => ({
    sub: 'google-subject-123',
    email: existingUser.email,
    email_verified: true,
  });
  User.findOne = async () => existingUser;
  User.create = async () => assert.fail('an existing email should be linked, not duplicated');

  const response = makeResponse();
  await googleLoginUser({ body: { credential: 'verified-google-token' } }, response);

  assert.equal(existingUser.googleId, 'google-subject-123');
  assert.equal(response.body.role, 'admin');
  assert.ok(response.body.token);
});

test('Google sign-in rejects an email linked to a different Google identity', async (t) => {
  const originals = getOriginals();
  restoreAfterTest(t, originals);
  process.env.GOOGLE_CLIENT_ID = 'test-google-client-id';
  googleAuth.verifyGoogleCredential = async () => ({
    sub: 'new-google-subject',
    email: 'existing@example.com',
    email_verified: true,
  });
  User.findOne = async () => ({ googleId: 'original-google-subject' });
  User.create = async () => assert.fail('a conflicting identity must not create another account');

  const response = makeResponse();
  await googleLoginUser({ body: { credential: 'verified-google-token' } }, response);

  assert.equal(response.statusCode, 409);
});

test('Google sign-in rejects unverified email addresses', async (t) => {
  const originals = getOriginals();
  restoreAfterTest(t, originals);
  process.env.GOOGLE_CLIENT_ID = 'test-google-client-id';
  googleAuth.verifyGoogleCredential = async () => ({
    sub: 'google-subject-123',
    email: 'new@example.com',
    email_verified: false,
  });
  User.create = async () => {
    assert.fail('unverified Google account must not be created');
  };

  const response = makeResponse();
  await googleLoginUser({ body: { credential: 'unverified-google-token' } }, response);

  assert.equal(response.statusCode, 401);
  assert.match(response.body.message, /verified email/i);
});

test('Google sign-in reports missing provider configuration', async (t) => {
  const originals = getOriginals();
  restoreAfterTest(t, originals);
  delete process.env.GOOGLE_CLIENT_ID;
  googleAuth.verifyGoogleCredential = async () => {
    assert.fail('verification must not run without client configuration');
  };

  const response = makeResponse();
  await googleLoginUser({ body: { credential: 'any-token' } }, response);

  assert.equal(response.statusCode, 503);
  assert.match(response.body.message, /not configured/i);
});
