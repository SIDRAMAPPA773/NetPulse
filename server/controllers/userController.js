const mongoose = require('mongoose');
const User = require('../models/User');
const { recordAuditEvent, getRequestIpAddress } = require('../utils/auditLogger');

const requestAdminAccess = async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    if (user.role === 'admin') {
      return res.status(409).json({ message: 'Your account already has administrator access' });
    }
    if (user.accessRequestStatus === 'pending') {
      return res.status(409).json({ message: 'Your administrator access request is already pending' });
    }

    user.accessRequestStatus = 'pending';
    user.accessRequestedAt = new Date();
    user.accessRequestReviewedAt = null;
    user.accessRequestReviewedBy = null;
    await user.save();

    return res.json({
      accessRequestStatus: user.accessRequestStatus,
      accessRequestedAt: user.accessRequestedAt,
      message: 'Your request was sent to an administrator for review',
    });
  } catch (error) {
    console.error('Administrator access request failed:', error.name || 'UnknownError');
    return res.status(500).json({ message: 'Unable to submit administrator access request' });
  }
};

const listAdminAccessRequests = async (_req, res) => {
  try {
    const requests = await User.find({
      role: 'viewer',
      accessRequestStatus: 'pending',
    })
      .select('_id name email accessRequestStatus accessRequestedAt')
      .sort({ accessRequestedAt: 1 })
      .lean();
    return res.json(requests);
  } catch (error) {
    console.error('Administrator access request list failed:', error.name || 'UnknownError');
    return res.status(500).json({ message: 'Unable to load administrator access requests' });
  }
};

const reviewAdminAccessRequest = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid user ID' });
    }
    const { decision } = req.body || {};
    if (!['approve', 'reject'].includes(decision)) {
      return res.status(400).json({ message: 'Decision must be approve or reject' });
    }

    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    if (user.role !== 'viewer' || user.accessRequestStatus !== 'pending') {
      return res.status(409).json({ message: 'This user has no pending administrator access request' });
    }

    user.accessRequestStatus = decision === 'approve' ? 'approved' : 'rejected';
    user.accessRequestReviewedAt = new Date();
    user.accessRequestReviewedBy = req.user._id;
    if (decision === 'approve') user.role = 'admin';
    await user.save();
    await recordAuditEvent({
      action: decision === 'approve' ? 'ADMIN_ACCESS_GRANTED' : 'ADMIN_ACCESS_REQUEST_REJECTED',
      category: 'SECURITY',
      userId: req.user._id,
      userName: req.user.name,
      userEmail: req.user.email,
      targetId: user._id,
      targetName: user.name,
      ipAddress: getRequestIpAddress(req),
      details: {
        decision,
        reviewedAccountEmail: user.email,
        previousRole: 'viewer',
        newRole: user.role,
      },
    });

    return res.json({
      _id: user._id,
      name: user.name,
      email: user.email,
      role: user.role,
      accessRequestStatus: user.accessRequestStatus,
      accessRequestReviewedAt: user.accessRequestReviewedAt,
      message: decision === 'approve'
        ? 'Administrator access approved'
        : 'Administrator access request rejected',
    });
  } catch (error) {
    console.error('Administrator access request review failed:', error.name || 'UnknownError');
    return res.status(500).json({ message: 'Unable to review administrator access request' });
  }
};

module.exports = {
  requestAdminAccess,
  listAdminAccessRequests,
  reviewAdminAccessRequest,
};
