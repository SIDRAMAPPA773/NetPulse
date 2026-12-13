const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const User = require('../models/User');
const AuditLog = require('../models/AuditLog');
const {
  requestAdminAccess,
  reviewAdminAccessRequest,
} = require('../controllers/userController');

const originalAuditCreate = AuditLog.create;
const auditEntries = [];
AuditLog.create = async (entry) => {
  auditEntries.push(entry);
  return entry;
};
test.after(() => {
  AuditLog.create = originalAuditCreate;
});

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

function mockFindById(t, implementation) {
  const original = User.findById;
  User.findById = implementation;
  t.after(() => {
    User.findById = original;
  });
}

test('viewer can request administrator access without gaining elevated role', async (t) => {
  const id = new mongoose.Types.ObjectId();
  const user = {
    _id: id,
    role: 'viewer',
    accessRequestStatus: 'none',
    save: async () => {},
  };
  mockFindById(t, async () => user);

  const response = makeResponse();
  await requestAdminAccess({ user: { _id: id } }, response);

  assert.equal(response.body.accessRequestStatus, 'pending');
  assert.equal(user.role, 'viewer');
  assert.ok(user.accessRequestedAt instanceof Date);
});

test('administrator approval grants admin role and records reviewer', async (t) => {
  const id = new mongoose.Types.ObjectId();
  const adminId = new mongoose.Types.ObjectId();
  const user = {
    _id: id,
    name: 'Viewer',
    email: 'viewer@example.com',
    role: 'viewer',
    accessRequestStatus: 'pending',
    save: async () => {},
  };
  mockFindById(t, async () => user);

  const response = makeResponse();
  await reviewAdminAccessRequest({
    params: { id: String(id) },
    body: { decision: 'approve' },
    user: { _id: adminId },
  }, response);

  assert.equal(response.body.role, 'admin');
  assert.equal(response.body.accessRequestStatus, 'approved');
  assert.equal(user.accessRequestReviewedBy, adminId);
  assert.ok(user.accessRequestReviewedAt instanceof Date);
  assert.equal(auditEntries[0].action, 'ADMIN_ACCESS_GRANTED');
  assert.equal(auditEntries[0].category, 'SECURITY');
  assert.equal(auditEntries[0].targetName, 'Viewer');
});

test('administrator rejection keeps the account as viewer', async (t) => {
  const id = new mongoose.Types.ObjectId();
  const user = {
    _id: id,
    name: 'Viewer',
    email: 'viewer@example.com',
    role: 'viewer',
    accessRequestStatus: 'pending',
    save: async () => {},
  };
  mockFindById(t, async () => user);

  const response = makeResponse();
  await reviewAdminAccessRequest({
    params: { id: String(id) },
    body: { decision: 'reject' },
    user: { _id: new mongoose.Types.ObjectId() },
  }, response);

  assert.equal(response.body.role, 'viewer');
  assert.equal(response.body.accessRequestStatus, 'rejected');
});

test('cannot approve an account without a pending access request', async (t) => {
  const id = new mongoose.Types.ObjectId();
  mockFindById(t, async () => ({
    _id: id,
    role: 'viewer',
    accessRequestStatus: 'none',
  }));

  const response = makeResponse();
  await reviewAdminAccessRequest({
    params: { id: String(id) },
    body: { decision: 'approve' },
    user: { _id: new mongoose.Types.ObjectId() },
  }, response);

  assert.equal(response.statusCode, 409);
});

test('viewer cannot submit a second request while one is pending', async (t) => {
  mockFindById(t, async () => ({
    role: 'viewer',
    accessRequestStatus: 'pending',
  }));

  const response = makeResponse();
  await requestAdminAccess({ params: {}, user: { _id: new mongoose.Types.ObjectId() } }, response);

  assert.equal(response.statusCode, 409);
});
